use std::path::{Component, Path, PathBuf};

use serde::Serialize;

use crate::actions::{ActionResult, Outcome, blocked_by_operation, plural};
use crate::git::{CommandRecord, Git, GitError, failure_message};
use crate::status::repo_status;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    Modified,
    Added,
    Deleted,
    Renamed,
    Copied,
    TypeChanged,
    Conflicted,
    Untracked,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub original_path: Option<String>,
    pub kind: ChangeKind,
    pub staged: bool,
    pub unstaged: bool,
}

fn kind_from_xy(xy: &str) -> ChangeKind {
    let mut codes = xy.chars();
    let index = codes.next().unwrap_or('.');
    let worktree = codes.next().unwrap_or('.');
    let either = |code| index == code || worktree == code;
    if either('R') {
        ChangeKind::Renamed
    } else if either('C') {
        ChangeKind::Copied
    } else if either('A') {
        ChangeKind::Added
    } else if either('D') {
        ChangeKind::Deleted
    } else if either('T') {
        ChangeKind::TypeChanged
    } else {
        ChangeKind::Modified
    }
}

fn tracked_change(xy: &str, path: &str, original_path: Option<String>) -> FileChange {
    FileChange {
        path: path.to_string(),
        original_path,
        kind: kind_from_xy(xy),
        staged: !xy.starts_with('.'),
        unstaged: !xy.ends_with('.'),
    }
}

pub fn parse_changes(output: &str) -> Vec<FileChange> {
    let mut changes = Vec::new();
    let mut entries = output.split('\0').filter(|e| !e.is_empty());
    while let Some(entry) = entries.next() {
        match entry.as_bytes().first() {
            Some(b'1') => {
                let fields: Vec<&str> = entry.splitn(9, ' ').collect();
                if let [_, xy, .., path] = fields[..] {
                    changes.push(tracked_change(xy, path, None));
                }
            }
            Some(b'2') => {
                let fields: Vec<&str> = entry.splitn(10, ' ').collect();
                let original = entries.next().map(str::to_string);
                if let [_, xy, .., path] = fields[..] {
                    changes.push(tracked_change(xy, path, original));
                }
            }
            Some(b'u') => {
                let fields: Vec<&str> = entry.splitn(11, ' ').collect();
                if let Some(path) = fields.get(10) {
                    changes.push(FileChange {
                        path: path.to_string(),
                        original_path: None,
                        kind: ChangeKind::Conflicted,
                        staged: false,
                        unstaged: true,
                    });
                }
            }
            Some(b'?') => {
                if let Some(path) = entry.strip_prefix("? ") {
                    changes.push(FileChange {
                        path: path.to_string(),
                        original_path: None,
                        kind: ChangeKind::Untracked,
                        staged: false,
                        unstaged: true,
                    });
                }
            }
            _ => {}
        }
    }
    changes
}

pub async fn list_changes(git: &mut Git) -> Result<Vec<FileChange>, GitError> {
    let output = git
        .run_ok(&["status", "--porcelain=v2", "-z", "--untracked-files=normal"])
        .await?;
    Ok(parse_changes(&output))
}

fn action_result(outcome: Outcome, git: Git) -> ActionResult {
    ActionResult {
        outcome,
        follow_up: None,
        undo: None,
        commands: git.into_log(),
    }
}

fn safe_repo_path(repo: &Path, relative: &str) -> Option<PathBuf> {
    let trimmed = relative.trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let rel = Path::new(trimmed);
    if rel.is_absolute()
        || rel.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return None;
    }
    Some(repo.join(rel))
}

pub async fn stage_files(mut git: Git, files: &[String]) -> Result<ActionResult, GitError> {
    if files.is_empty() {
        return Ok(action_result(Outcome::succeeded("Nothing to stage"), git));
    }
    let mut args = vec!["add", "--"];
    args.extend(files.iter().map(String::as_str));
    let record = git.run(&args).await?;
    let outcome = if record.success() {
        Outcome::succeeded(format!("Staged {}", plural(files.len() as u32, "file")))
    } else {
        Outcome::failed(failure_message(&record))
    };
    Ok(action_result(outcome, git))
}

pub async fn unstage_files(mut git: Git, files: &[String]) -> Result<ActionResult, GitError> {
    if files.is_empty() {
        return Ok(action_result(Outcome::succeeded("Nothing to unstage"), git));
    }
    let has_head = git
        .succeeds(&["rev-parse", "--verify", "--quiet", "HEAD"])
        .await?;
    let mut args = if has_head {
        vec!["reset", "--quiet", "HEAD", "--"]
    } else {
        vec!["rm", "--cached", "--quiet", "-r", "--"]
    };
    args.extend(files.iter().map(String::as_str));
    let record = git.run(&args).await?;
    let outcome = if record.success() {
        Outcome::succeeded(format!("Unstaged {}", plural(files.len() as u32, "file")))
    } else {
        Outcome::failed(failure_message(&record))
    };
    Ok(action_result(outcome, git))
}

pub async fn stage_all(mut git: Git, include_untracked: bool) -> Result<ActionResult, GitError> {
    let flag = if include_untracked {
        "--all"
    } else {
        "--update"
    };
    let record = git.run(&["add", flag]).await?;
    let outcome = if record.success() {
        Outcome::succeeded(if include_untracked {
            "Staged all changes including untracked files"
        } else {
            "Staged all tracked changes"
        })
    } else {
        Outcome::failed(failure_message(&record))
    };
    Ok(action_result(outcome, git))
}

pub async fn discard_changes(mut git: Git, files: &[String]) -> Result<ActionResult, GitError> {
    if files.is_empty() {
        return Ok(action_result(Outcome::succeeded("Nothing to discard"), git));
    }
    let status = repo_status(&mut git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(action_result(blocked, git));
    }

    let current = list_changes(&mut git).await?;
    let mut to_restore: Vec<String> = Vec::new();
    let mut to_unstage_added: Vec<String> = Vec::new();
    let mut to_trash: Vec<String> = Vec::new();

    for file in files {
        let Some(change) = current.iter().find(|c| &c.path == file) else {
            continue;
        };
        match change.kind {
            ChangeKind::Untracked => to_trash.push(change.path.clone()),
            ChangeKind::Added => {
                to_unstage_added.push(change.path.clone());
                to_trash.push(change.path.clone());
            }
            ChangeKind::Renamed => {
                to_unstage_added.push(change.path.clone());
                to_trash.push(change.path.clone());
                if let Some(original) = &change.original_path {
                    to_restore.push(original.clone());
                }
            }
            _ => to_restore.push(change.path.clone()),
        }
    }

    if to_restore.is_empty() && to_unstage_added.is_empty() && to_trash.is_empty() {
        return Ok(action_result(Outcome::succeeded("Nothing to discard"), git));
    }

    if !to_unstage_added.is_empty() {
        let mut args = vec!["rm", "--cached", "--quiet", "-r", "--"];
        args.extend(to_unstage_added.iter().map(String::as_str));
        let record = git.run(&args).await?;
        if !record.success() {
            return Ok(action_result(
                Outcome::failed(failure_message(&record)),
                git,
            ));
        }
    }

    if !to_restore.is_empty() {
        let mut args = vec!["restore", "--staged", "--worktree", "--"];
        args.extend(to_restore.iter().map(String::as_str));
        let record = git.run(&args).await?;
        if !record.success() {
            return Ok(action_result(
                Outcome::failed(failure_message(&record)),
                git,
            ));
        }
    }

    for relative in &to_trash {
        let Some(full_path) = safe_repo_path(git.repo(), relative) else {
            return Ok(action_result(
                Outcome::failed(format!("Invalid path: {relative}")),
                git,
            ));
        };
        if !full_path.exists() && full_path.symlink_metadata().is_err() {
            continue;
        }
        let path_for_task = full_path.clone();
        let removed = tokio::task::spawn_blocking(move || {
            crate::artifacts::Removal::Trash.remove(&path_for_task)
        })
        .await
        .map_err(|e| GitError::Failed {
            args: format!("move-to-trash {relative}"),
            message: e.to_string(),
        })?;
        git.record(CommandRecord::filesystem(
            &["move-to-trash", relative],
            removed.as_ref().err().cloned(),
        ));
        if let Err(error) = removed {
            return Ok(action_result(
                Outcome::failed(format!("Couldn't move {relative} to the Trash: {error}")),
                git,
            ));
        }
    }

    let count = files.len() as u32;
    Ok(action_result(
        Outcome::succeeded(format!("Discarded changes in {}", plural(count, "file"))),
        git,
    ))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::test_support::Fixture;

    fn change(path: &str, kind: ChangeKind, staged: bool, unstaged: bool) -> FileChange {
        FileChange {
            path: path.into(),
            original_path: None,
            kind,
            staged,
            unstaged,
        }
    }

    #[test]
    fn parses_every_entry_type() {
        let output = "1 .M N... 100644 100644 100644 aaa aaa src/with space.rs\0\
1 A. N... 000000 100644 100644 000 bbb new.rs\0\
1 MD N... 100644 100644 000000 ccc ddd both.rs\0\
2 R. N... 100644 100644 100644 eee eee R100 renamed.rs\0original.rs\0\
u UU N... 100644 100644 100644 100644 f g h conflict.rs\0\
? scratch/\0\
! ignored.log\0";
        assert_eq!(
            parse_changes(output),
            vec![
                change("src/with space.rs", ChangeKind::Modified, false, true),
                change("new.rs", ChangeKind::Added, true, false),
                change("both.rs", ChangeKind::Deleted, true, true),
                FileChange {
                    original_path: Some("original.rs".into()),
                    ..change("renamed.rs", ChangeKind::Renamed, true, false)
                },
                change("conflict.rs", ChangeKind::Conflicted, false, true),
                change("scratch/", ChangeKind::Untracked, false, true),
            ]
        );
    }

    #[tokio::test]
    async fn lists_changes_in_a_real_repository() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("README.md"), "changed\n").unwrap();
        fs::write(fixture.work.join("with space.txt"), "x").unwrap();
        fixture.git(&fixture.work, &["mv", "README.md", "RENAMED.md"]);

        let changes = list_changes(&mut Git::new(&fixture.work)).await.unwrap();
        assert_eq!(
            changes,
            vec![
                FileChange {
                    original_path: Some("README.md".into()),
                    ..change("RENAMED.md", ChangeKind::Renamed, true, true)
                },
                change("with space.txt", ChangeKind::Untracked, false, true),
            ]
        );
    }

    #[tokio::test]
    async fn stages_and_unstages_individual_and_untracked_files() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("README.md"), "changed\n").unwrap();
        fs::write(fixture.work.join("new.txt"), "hello\n").unwrap();

        let staged = stage_files(Git::new(&fixture.work), &["new.txt".into()])
            .await
            .unwrap();
        assert_eq!(staged.outcome, Outcome::succeeded("Staged 1 file"));

        let changes = list_changes(&mut Git::new(&fixture.work)).await.unwrap();
        assert!(
            changes
                .iter()
                .any(|c| c.path == "new.txt" && c.kind == ChangeKind::Added && c.staged)
        );
        assert!(
            changes
                .iter()
                .any(|c| c.path == "README.md" && !c.staged && c.unstaged)
        );

        let unstaged = unstage_files(Git::new(&fixture.work), &["new.txt".into()])
            .await
            .unwrap();
        assert_eq!(unstaged.outcome, Outcome::succeeded("Unstaged 1 file"));

        let changes = list_changes(&mut Git::new(&fixture.work)).await.unwrap();
        assert!(
            changes
                .iter()
                .any(|c| c.path == "new.txt" && c.kind == ChangeKind::Untracked)
        );
    }

    #[tokio::test]
    async fn stage_all_respects_include_untracked() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("README.md"), "changed\n").unwrap();
        fs::write(fixture.work.join("new.txt"), "hello\n").unwrap();

        let tracked_only = stage_all(Git::new(&fixture.work), false).await.unwrap();
        assert_eq!(
            tracked_only.outcome,
            Outcome::succeeded("Staged all tracked changes")
        );
        let changes = list_changes(&mut Git::new(&fixture.work)).await.unwrap();
        assert!(changes.iter().any(|c| c.path == "README.md" && c.staged));
        assert!(
            changes
                .iter()
                .any(|c| c.path == "new.txt" && c.kind == ChangeKind::Untracked)
        );

        let all = stage_all(Git::new(&fixture.work), true).await.unwrap();
        assert_eq!(
            all.outcome,
            Outcome::succeeded("Staged all changes including untracked files")
        );
        let changes = list_changes(&mut Git::new(&fixture.work)).await.unwrap();
        assert!(changes.iter().any(|c| c.path == "new.txt" && c.staged));
    }

    #[tokio::test]
    async fn discards_tracked_and_staged_changes() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("README.md"), "dirty\n").unwrap();
        fixture.git(&fixture.work, &["add", "README.md"]);
        fs::write(fixture.work.join("README.md"), "dirtier\n").unwrap();

        let result = discard_changes(Git::new(&fixture.work), &["README.md".into()])
            .await
            .unwrap();
        assert_eq!(
            result.outcome,
            Outcome::succeeded("Discarded changes in 1 file")
        );
        assert_eq!(
            fs::read_to_string(fixture.work.join("README.md")).unwrap(),
            "hello\n"
        );
        assert!(
            list_changes(&mut Git::new(&fixture.work))
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn rejects_escaping_repo_paths() {
        let repo = Path::new("/tmp/repo");
        assert!(safe_repo_path(repo, "../outside.txt").is_none());
        assert!(safe_repo_path(repo, "/abs/path.txt").is_none());
        assert!(safe_repo_path(repo, "").is_none());
        assert_eq!(
            safe_repo_path(repo, "sub/file.txt"),
            Some(repo.join("sub/file.txt"))
        );
        assert_eq!(safe_repo_path(repo, "scratch/"), Some(repo.join("scratch")));
    }
}
