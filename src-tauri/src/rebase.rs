use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::actions::{ActionResult, Outcome, SkipReason, blocked_by_operation, plural};
use crate::git::{Git, GitError, failure_message};
use crate::status::{InProgressOperation, detect_operation, repo_status};

const MAX_REBASE_COMMITS: usize = 200;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RebaseCommit {
    pub sha: String,
    pub short_sha: String,
    pub author: String,
    pub date_unix: i64,
    pub subject: String,
    pub body: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RebaseAction {
    Pick,
    Reword,
    Squash,
    Fixup,
    Drop,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RebasePlanEntry {
    pub action: RebaseAction,
    pub sha: String,
    #[serde(default)]
    pub message: Option<String>,
}

fn shell_quote_path(path: &Path) -> String {
    let normalized = path.to_string_lossy().replace('\\', "/");
    format!("'{}'", normalized.replace('\'', "'\\''"))
}

pub async fn list_rebase_commits(git: &mut Git, onto: &str) -> Result<Vec<RebaseCommit>, GitError> {
    let onto = onto.trim();
    if onto.is_empty() || onto.starts_with('-') {
        return Err(GitError::Failed {
            args: "log".into(),
            message: "Invalid rebase base".into(),
        });
    }
    let range = format!("{onto}..HEAD");
    let max_count = format!("--max-count={MAX_REBASE_COMMITS}");
    let output = git
        .run_ok(&[
            "log",
            "--reverse",
            "--no-merges",
            "--no-color",
            &max_count,
            "--format=%H%x00%h%x00%an%x00%ct%x00%s%x00%b%x1e",
            &range,
        ])
        .await?;
    let commits = output
        .split('\x1e')
        .map(|r| r.trim_start_matches('\n'))
        .filter(|r| !r.is_empty())
        .filter_map(|record| {
            let mut fields = record.splitn(6, '\0');
            Some(RebaseCommit {
                sha: fields.next()?.to_string(),
                short_sha: fields.next()?.to_string(),
                author: fields.next()?.to_string(),
                date_unix: fields.next()?.parse().unwrap_or(0),
                subject: fields.next()?.to_string(),
                body: fields.next().unwrap_or_default().trim().to_string(),
            })
        })
        .collect();
    Ok(commits)
}

fn result(outcome: Outcome, git: Git) -> ActionResult {
    ActionResult {
        outcome,
        follow_up: None,
        undo: None,
        commands: git.into_log(),
    }
}

pub async fn run_interactive_rebase(
    mut git: Git,
    onto: &str,
    entries: &[RebasePlanEntry],
) -> Result<ActionResult, GitError> {
    let onto = onto.trim();
    if onto.is_empty() || onto.starts_with('-') {
        return Ok(result(Outcome::failed("Invalid rebase target"), git));
    }
    if entries.is_empty() {
        return Ok(result(Outcome::failed("Rebase plan has no commits"), git));
    }
    for entry in entries {
        if entry.sha.is_empty()
            || entry.sha.starts_with('-')
            || !entry.sha.chars().all(|c| c.is_ascii_hexdigit())
        {
            return Ok(result(
                Outcome::failed(format!("Invalid commit SHA: {}", entry.sha)),
                git,
            ));
        }
    }

    let status = repo_status(&mut git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(result(blocked, git));
    }
    let dirty = status.working_tree.tracked_changes + status.working_tree.conflicts;
    if dirty > 0 {
        return Ok(result(
            Outcome::skipped(
                SkipReason::UncommittedChanges,
                format!("{} with uncommitted changes", plural(dirty, "file")),
            ),
            git,
        ));
    }

    let git_dir = git.run_ok(&["rev-parse", "--absolute-git-dir"]).await?;
    let plan_dir = Path::new(git_dir.trim()).join("clonefleet-rebase");
    let _ = fs::remove_dir_all(&plan_dir);
    fs::create_dir_all(&plan_dir).map_err(GitError::Spawn)?;

    let mut todo = String::new();
    for (index, entry) in entries.iter().enumerate() {
        match entry.action {
            RebaseAction::Pick => {
                todo.push_str(&format!("pick {}\n", entry.sha));
            }
            RebaseAction::Drop => {
                todo.push_str(&format!("drop {}\n", entry.sha));
            }
            RebaseAction::Fixup => {
                todo.push_str(&format!("fixup {}\n", entry.sha));
            }
            RebaseAction::Reword => {
                todo.push_str(&format!("pick {}\n", entry.sha));
                if let Some(msg) = entry
                    .message
                    .as_deref()
                    .map(str::trim)
                    .filter(|m| !m.is_empty())
                {
                    let msg_path = plan_dir.join(format!("msg-{index}.txt"));
                    fs::write(&msg_path, format!("{msg}\n")).map_err(GitError::Spawn)?;
                    todo.push_str(&format!(
                        "exec git commit --amend --file={}\n",
                        shell_quote_path(&msg_path)
                    ));
                }
            }
            RebaseAction::Squash => {
                if let Some(msg) = entry
                    .message
                    .as_deref()
                    .map(str::trim)
                    .filter(|m| !m.is_empty())
                {
                    let msg_path = plan_dir.join(format!("msg-{index}.txt"));
                    fs::write(&msg_path, format!("{msg}\n")).map_err(GitError::Spawn)?;
                    todo.push_str(&format!("fixup {}\n", entry.sha));
                    todo.push_str(&format!(
                        "exec git commit --amend --file={}\n",
                        shell_quote_path(&msg_path)
                    ));
                } else {
                    todo.push_str(&format!("squash {}\n", entry.sha));
                }
            }
        }
    }

    let todo_path = plan_dir.join("todo");
    fs::write(&todo_path, &todo).map_err(GitError::Spawn)?;
    let seq_editor = format!("sequence.editor=cp {}", shell_quote_path(&todo_path));

    let rebased = git
        .run(&[
            "-c",
            "rebase.autoStash=false",
            "-c",
            "rebase.updateRefs=false",
            "-c",
            "core.editor=:",
            "-c",
            &seq_editor,
            "rebase",
            "-i",
            onto,
        ])
        .await?;

    if rebased.success() {
        let _ = fs::remove_dir_all(&plan_dir);
        return Ok(result(
            Outcome::succeeded(format!("Interactive rebase onto {onto} completed")),
            git,
        ));
    }

    if detect_operation(git_dir.trim().as_ref()) == Some(InProgressOperation::Rebase) {
        return Ok(result(
            Outcome::failed(format!(
                "Interactive rebase onto {onto} paused on conflicts; resolve them and continue, or abort"
            )),
            git,
        ));
    }
    let _ = fs::remove_dir_all(&plan_dir);
    Ok(result(Outcome::failed(failure_message(&rebased)), git))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::Fixture;

    #[tokio::test]
    async fn lists_and_runs_interactive_rebase_with_reword_squash_and_drop() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "-c", "feature"]);
        fixture.commit(&fixture.work, "a.txt", "a\n", "first");
        fixture.commit(&fixture.work, "b.txt", "b\n", "second");
        fixture.commit(&fixture.work, "c.txt", "c\n", "drop me");

        let commits = list_rebase_commits(&mut Git::new(&fixture.work), "main")
            .await
            .unwrap();
        assert_eq!(commits.len(), 3);
        assert_eq!(commits[0].subject, "first");
        assert_eq!(commits[1].subject, "second");
        assert_eq!(commits[2].subject, "drop me");

        let plan = vec![
            RebasePlanEntry {
                action: RebaseAction::Reword,
                sha: commits[0].sha.clone(),
                message: Some("first reworded".into()),
            },
            RebasePlanEntry {
                action: RebaseAction::Squash,
                sha: commits[1].sha.clone(),
                message: Some("combined first and second".into()),
            },
            RebasePlanEntry {
                action: RebaseAction::Drop,
                sha: commits[2].sha.clone(),
                message: None,
            },
        ];

        let outcome = run_interactive_rebase(Git::new(&fixture.work), "main", &plan)
            .await
            .unwrap();
        assert_eq!(
            outcome.outcome,
            Outcome::succeeded("Interactive rebase onto main completed")
        );

        let remaining = list_rebase_commits(&mut Git::new(&fixture.work), "main")
            .await
            .unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].subject, "combined first and second");
        assert!(fixture.work.join("a.txt").exists());
        assert!(fixture.work.join("b.txt").exists());
        assert!(!fixture.work.join("c.txt").exists());
    }
}
