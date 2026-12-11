use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::actions::{ActionResult, Outcome};
use crate::git::{CommandRecord, Git, GitError, failure_message};

const MAX_CONFLICT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ConflictSegment {
    Context {
        text: String,
    },
    Conflict {
        id: usize,
        ours_label: String,
        theirs_label: String,
        ours: String,
        base: Option<String>,
        theirs: String,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile {
    pub path: String,
    pub raw: String,
    pub segments: Vec<ConflictSegment>,
    pub conflict_count: usize,
}

fn safe_file_path(repo: &Path, relative: &str) -> Option<PathBuf> {
    if relative.is_empty() {
        return None;
    }
    let rel = Path::new(relative);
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

pub fn parse_conflicts(raw: &str) -> (Vec<ConflictSegment>, usize) {
    let mut segments = Vec::new();
    let mut context = String::new();
    let mut conflict_count = 0;

    enum State {
        Context,
        Ours {
            ours_label: String,
            ours: String,
        },
        Base {
            ours_label: String,
            ours: String,
            base: String,
        },
        Theirs {
            ours_label: String,
            ours: String,
            base: Option<String>,
            theirs: String,
        },
    }

    let mut state = State::Context;
    for line in raw.split_inclusive('\n') {
        let stripped = line.trim_end_matches(&['\r', '\n'][..]);
        state = match state {
            State::Context => {
                if let Some(label) = stripped.strip_prefix("<<<<<<<") {
                    if !context.is_empty() {
                        segments.push(ConflictSegment::Context {
                            text: std::mem::take(&mut context),
                        });
                    }
                    State::Ours {
                        ours_label: label.trim().to_string(),
                        ours: String::new(),
                    }
                } else {
                    context.push_str(line);
                    State::Context
                }
            }
            State::Ours {
                ours_label,
                mut ours,
            } => {
                if stripped.starts_with("|||||||") {
                    State::Base {
                        ours_label,
                        ours,
                        base: String::new(),
                    }
                } else if stripped == "=======" {
                    State::Theirs {
                        ours_label,
                        ours,
                        base: None,
                        theirs: String::new(),
                    }
                } else {
                    ours.push_str(line);
                    State::Ours { ours_label, ours }
                }
            }
            State::Base {
                ours_label,
                ours,
                mut base,
            } => {
                if stripped == "=======" {
                    State::Theirs {
                        ours_label,
                        ours,
                        base: Some(base),
                        theirs: String::new(),
                    }
                } else {
                    base.push_str(line);
                    State::Base {
                        ours_label,
                        ours,
                        base,
                    }
                }
            }
            State::Theirs {
                ours_label,
                ours,
                base,
                mut theirs,
            } => {
                if let Some(label) = stripped.strip_prefix(">>>>>>>") {
                    let id = conflict_count;
                    conflict_count += 1;
                    segments.push(ConflictSegment::Conflict {
                        id,
                        ours_label,
                        theirs_label: label.trim().to_string(),
                        ours,
                        base,
                        theirs,
                    });
                    State::Context
                } else {
                    theirs.push_str(line);
                    State::Theirs {
                        ours_label,
                        ours,
                        base,
                        theirs,
                    }
                }
            }
        };
    }

    match state {
        State::Context => {
            if !context.is_empty() {
                segments.push(ConflictSegment::Context { text: context });
            }
        }
        State::Ours { ours_label, ours } => {
            context.push_str(&format!("<<<<<<< {ours_label}\n{ours}"));
            segments.push(ConflictSegment::Context { text: context });
        }
        State::Base {
            ours_label,
            ours,
            base,
        } => {
            context.push_str(&format!("<<<<<<< {ours_label}\n{ours}|||||||\n{base}"));
            segments.push(ConflictSegment::Context { text: context });
        }
        State::Theirs {
            ours_label,
            ours,
            base,
            theirs,
        } => {
            let base_part = base.map(|b| format!("|||||||\n{b}")).unwrap_or_default();
            context.push_str(&format!(
                "<<<<<<< {ours_label}\n{ours}{base_part}=======\n{theirs}"
            ));
            segments.push(ConflictSegment::Context { text: context });
        }
    }

    (segments, conflict_count)
}

async fn load_diff3_segments(git: &mut Git, file: &str) -> Option<(Vec<ConflictSegment>, usize)> {
    let base_ref = format!(":1:{file}");
    let ours_ref = format!(":2:{file}");
    let theirs_ref = format!(":3:{file}");
    let base = git.run(&["show", &base_ref]).await.ok()?;
    let ours = git.run(&["show", &ours_ref]).await.ok()?;
    let theirs = git.run(&["show", &theirs_ref]).await.ok()?;
    if !base.success() || !ours.success() || !theirs.success() {
        return None;
    }

    let git_dir = git
        .run_ok(&["rev-parse", "--absolute-git-dir"])
        .await
        .ok()?;
    let tmp_dir = Path::new(git_dir.trim()).join("clonefleet-diff3");
    let _ = fs::remove_dir_all(&tmp_dir);
    fs::create_dir_all(&tmp_dir).ok()?;
    let ours_path = tmp_dir.join("ours");
    let base_path = tmp_dir.join("base");
    let theirs_path = tmp_dir.join("theirs");
    fs::write(&ours_path, &ours.stdout).ok()?;
    fs::write(&base_path, &base.stdout).ok()?;
    fs::write(&theirs_path, &theirs.stdout).ok()?;

    let merged = git
        .run(&[
            "merge-file",
            "--diff3",
            "-p",
            "-L",
            "HEAD",
            "-L",
            "base",
            "-L",
            "incoming",
            ours_path.to_str()?,
            base_path.to_str()?,
            theirs_path.to_str()?,
        ])
        .await
        .ok();
    let _ = fs::remove_dir_all(&tmp_dir);

    let output = merged?.stdout;
    Some(parse_conflicts(&output))
}

pub async fn read_conflict(git: &mut Git, file: &str) -> Result<ConflictFile, String> {
    let Some(full_path) = safe_file_path(git.repo(), file) else {
        return Err(format!("Invalid file path: {file}"));
    };
    let meta = fs::metadata(&full_path).map_err(|e| format!("Could not read {file}: {e}"))?;
    if meta.len() as usize > MAX_CONFLICT_BYTES {
        return Err(format!(
            "{file} is too large to edit in-app ({} bytes); open it in an external editor",
            meta.len()
        ));
    }
    let bytes = fs::read(&full_path).map_err(|e| format!("Could not read {file}: {e}"))?;
    let raw = String::from_utf8(bytes)
        .map_err(|_| format!("{file} is not valid UTF-8 text; open it in an external editor"))?;
    let (mut segments, mut conflict_count) = parse_conflicts(&raw);

    let needs_base = conflict_count == 0
        || segments
            .iter()
            .any(|s| matches!(s, ConflictSegment::Conflict { base: None, .. }));
    if needs_base && let Some((diff3_segments, diff3_count)) = load_diff3_segments(git, file).await
    {
        if conflict_count == 0 && diff3_count > 0 {
            segments = diff3_segments;
            conflict_count = diff3_count;
        } else {
            let bases: Vec<Option<String>> = diff3_segments
                .into_iter()
                .filter_map(|seg| match seg {
                    ConflictSegment::Conflict { base, .. } => Some(base),
                    ConflictSegment::Context { .. } => None,
                })
                .collect();
            let mut idx = 0;
            for seg in &mut segments {
                if let ConflictSegment::Conflict { base, .. } = seg {
                    if base.is_none()
                        && let Some(found) = bases.get(idx).cloned().flatten()
                    {
                        *base = Some(found);
                    }
                    idx += 1;
                }
            }
        }
    }

    Ok(ConflictFile {
        path: file.to_string(),
        raw,
        segments,
        conflict_count,
    })
}

pub async fn resolve_conflict(
    mut git: Git,
    file: &str,
    content: &str,
    mark_resolved: bool,
) -> Result<ActionResult, GitError> {
    let Some(full_path) = safe_file_path(git.repo(), file) else {
        return Ok(ActionResult {
            outcome: Outcome::failed(format!("Invalid file path: {file}")),
            follow_up: None,
            undo: None,
            commands: git.into_log(),
        });
    };
    let write_res = fs::write(&full_path, content).map_err(|e| e.to_string());
    git.record(CommandRecord::filesystem(
        &["write", file],
        write_res.as_ref().err().cloned(),
    ));
    if let Err(error) = write_res {
        return Ok(ActionResult {
            outcome: Outcome::failed(format!("Could not save {file}: {error}")),
            follow_up: None,
            undo: None,
            commands: git.into_log(),
        });
    }

    if !mark_resolved {
        return Ok(ActionResult {
            outcome: Outcome::succeeded(format!("Saved {file}")),
            follow_up: None,
            undo: None,
            commands: git.into_log(),
        });
    }

    let staged = git.run(&["add", "--", file]).await?;
    let outcome = if staged.success() {
        Outcome::succeeded(format!("Marked {file} as resolved"))
    } else {
        Outcome::failed(failure_message(&staged))
    };
    Ok(ActionResult {
        outcome,
        follow_up: None,
        undo: None,
        commands: git.into_log(),
    })
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ConflictSide {
    Ours,
    Theirs,
}

pub async fn resolve_conflict_side(
    mut git: Git,
    file: &str,
    side: ConflictSide,
) -> Result<ActionResult, GitError> {
    if safe_file_path(git.repo(), file).is_none() {
        return Ok(ActionResult {
            outcome: Outcome::failed(format!("Invalid file path: {file}")),
            follow_up: None,
            undo: None,
            commands: git.into_log(),
        });
    }
    let flag = match side {
        ConflictSide::Ours => "--ours",
        ConflictSide::Theirs => "--theirs",
    };
    let checked = git.run(&["checkout", flag, "--", file]).await?;
    if !checked.success() {
        return Ok(ActionResult {
            outcome: Outcome::failed(failure_message(&checked)),
            follow_up: None,
            undo: None,
            commands: git.into_log(),
        });
    }
    let staged = git.run(&["add", "--", file]).await?;
    let label = match side {
        ConflictSide::Ours => "ours",
        ConflictSide::Theirs => "theirs",
    };
    let outcome = if staged.success() {
        Outcome::succeeded(format!("Accepted {label} and marked {file} as resolved"))
    } else {
        Outcome::failed(failure_message(&staged))
    };
    Ok(ActionResult {
        outcome,
        follow_up: None,
        undo: None,
        commands: git.into_log(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::Fixture;

    #[test]
    fn parses_two_way_and_diff3_conflicts() {
        let raw = "top\n<<<<<<< HEAD\nours1\n=======\ntheirs1\n>>>>>>> main\nmid\n<<<<<<< HEAD\nours2\n||||||| base\norig\n=======\ntheirs2\n>>>>>>> main\nend\n";
        let (segments, count) = parse_conflicts(raw);
        assert_eq!(count, 2);
        assert_eq!(segments.len(), 5);
        assert_eq!(
            segments[1],
            ConflictSegment::Conflict {
                id: 0,
                ours_label: "HEAD".into(),
                theirs_label: "main".into(),
                ours: "ours1\n".into(),
                base: None,
                theirs: "theirs1\n".into(),
            }
        );
        assert_eq!(
            segments[3],
            ConflictSegment::Conflict {
                id: 1,
                ours_label: "HEAD".into(),
                theirs_label: "main".into(),
                ours: "ours2\n".into(),
                base: Some("orig\n".into()),
                theirs: "theirs2\n".into(),
            }
        );
    }

    #[tokio::test]
    async fn reads_and_resolves_a_real_merge_conflict() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "-c", "feature"]);
        fixture.commit(&fixture.work, "README.md", "feature line\n", "feature edit");
        fixture.git(&fixture.work, &["switch", "main"]);
        fixture.commit(&fixture.work, "README.md", "main line\n", "main edit");
        fixture.git(&fixture.work, &["switch", "feature"]);
        let merge = Git::new(&fixture.work)
            .run(&["merge", "main"])
            .await
            .unwrap();
        assert!(!merge.success());

        let conflict = read_conflict(&mut Git::new(&fixture.work), "README.md")
            .await
            .unwrap();
        assert_eq!(conflict.conflict_count, 1);
        assert!(matches!(
            &conflict.segments[0],
            ConflictSegment::Conflict { base: Some(base), .. } if base == "hello\n"
        ));

        let resolved = resolve_conflict(
            Git::new(&fixture.work),
            "README.md",
            "feature line\nmain line\n",
            true,
        )
        .await
        .unwrap();
        assert_eq!(
            resolved.outcome,
            Outcome::succeeded("Marked README.md as resolved")
        );
        assert_eq!(
            fs::read_to_string(fixture.work.join("README.md")).unwrap(),
            "feature line\nmain line\n"
        );
    }
}
