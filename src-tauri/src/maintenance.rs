use std::fs;
use std::path::Path;

use serde::Serialize;

use crate::actions::{Outcome, SkipReason, blocked_by_operation, plural};
use crate::git::{Git, GitError, failure_message};
use crate::status::repo_status;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SubmoduleState {
    Clean,
    Uninitialized,
    OutOfSync,
    Conflict,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleInfo {
    pub path: String,
    pub sha: String,
    pub state: SubmoduleState,
    pub describe: Option<String>,
}

pub fn parse_submodules(output: &str) -> Vec<SubmoduleInfo> {
    output
        .lines()
        .filter_map(|line| {
            let first = line.chars().next()?;
            let state = match first {
                ' ' => SubmoduleState::Clean,
                '-' => SubmoduleState::Uninitialized,
                '+' => SubmoduleState::OutOfSync,
                'U' => SubmoduleState::Conflict,
                _ => return None,
            };
            let rest = &line[first.len_utf8()..];
            let (sha, after_sha) = rest.split_once(' ')?;
            if sha.is_empty() {
                return None;
            }
            let (path, describe) = match after_sha.rfind(" (") {
                Some(idx) if after_sha.ends_with(')') => (
                    after_sha[..idx].to_string(),
                    Some(after_sha[idx + 2..after_sha.len() - 1].to_string()),
                ),
                _ => (after_sha.to_string(), None),
            };
            Some(SubmoduleInfo {
                path,
                sha: sha.to_string(),
                state,
                describe,
            })
        })
        .collect()
}

pub async fn list_submodules(git: &mut Git) -> Result<Vec<SubmoduleInfo>, GitError> {
    if !git.repo().join(".gitmodules").exists() {
        return Ok(Vec::new());
    }
    let output = git.run_ok(&["submodule", "status", "--recursive"]).await?;
    Ok(parse_submodules(&output))
}

pub async fn update_submodules(git: &mut Git) -> Result<Outcome, GitError> {
    let status = repo_status(git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(blocked);
    }
    let submodules = list_submodules(git).await?;
    if submodules.is_empty() {
        return Ok(Outcome::succeeded("No submodules"));
    }
    let updated = git
        .run(&["submodule", "update", "--init", "--recursive"])
        .await?;
    Ok(if updated.success() {
        Outcome::succeeded(format!(
            "Updated {}",
            plural(submodules.len() as u32, "submodule")
        ))
    } else {
        Outcome::failed(failure_message(&updated))
    })
}

fn dir_size(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0;
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_file() {
            total += meta.len();
        } else if meta.is_dir() {
            total += dir_size(&entry.path());
        }
    }
    total
}

fn format_bytes(bytes: u64) -> String {
    const UNITS: [&str; 4] = ["B", "kB", "MB", "GB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1000.0 && unit + 1 < UNITS.len() {
        value /= 1000.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

pub async fn run_gc(git: &mut Git, aggressive: bool) -> Result<Outcome, GitError> {
    let status = repo_status(git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(blocked);
    }
    let git_dir_str = git.run_ok(&["rev-parse", "--absolute-git-dir"]).await?;
    let git_dir = Path::new(git_dir_str.trim()).to_path_buf();
    let before = dir_size(&git_dir);

    let args: &[&str] = if aggressive {
        &["gc", "--aggressive", "--quiet"]
    } else {
        &["gc", "--quiet"]
    };
    let ran = git.run(args).await?;
    if !ran.success() {
        return Ok(Outcome::failed(failure_message(&ran)));
    }
    let after = dir_size(&git_dir);
    Ok(if before > after {
        Outcome::succeeded(format!(
            "Garbage collection finished (freed {})",
            format_bytes(before - after)
        ))
    } else {
        Outcome::succeeded("Garbage collection finished")
    })
}

fn uses_lfs(repo: &Path, git_dir: &Path) -> bool {
    if git_dir.join("lfs").exists() {
        return true;
    }
    if let Ok(attrs) = fs::read_to_string(repo.join(".gitattributes"))
        && attrs.contains("filter=lfs")
    {
        return true;
    }
    false
}

async fn run_lfs(git: &mut Git, subcommand: &str, verb: &str) -> Result<Outcome, GitError> {
    let status = repo_status(git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(blocked);
    }
    let git_dir_str = git.run_ok(&["rev-parse", "--absolute-git-dir"]).await?;
    if !uses_lfs(git.repo(), Path::new(git_dir_str.trim())) {
        return Ok(Outcome::skipped(
            SkipReason::NotFound,
            "Repository does not use Git LFS",
        ));
    }
    let ran = git.run(&["lfs", subcommand]).await?;
    Ok(if ran.success() {
        Outcome::succeeded(format!("Git LFS {verb} completed"))
    } else {
        Outcome::failed(failure_message(&ran))
    })
}

pub async fn lfs_pull(git: &mut Git) -> Result<Outcome, GitError> {
    run_lfs(git, "pull", "pull").await
}

pub async fn lfs_prune(git: &mut Git) -> Result<Outcome, GitError> {
    run_lfs(git, "prune", "prune").await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::Fixture;

    #[test]
    fn parses_submodule_status_lines() {
        let output = " abc1234 libs/core (v1.0.0)\n-def5678 vendor/uninit\n+1112223 libs/out-of-sync (heads/main)\nU9998887 libs/conflict\n";
        assert_eq!(
            parse_submodules(output),
            vec![
                SubmoduleInfo {
                    path: "libs/core".into(),
                    sha: "abc1234".into(),
                    state: SubmoduleState::Clean,
                    describe: Some("v1.0.0".into()),
                },
                SubmoduleInfo {
                    path: "vendor/uninit".into(),
                    sha: "def5678".into(),
                    state: SubmoduleState::Uninitialized,
                    describe: None,
                },
                SubmoduleInfo {
                    path: "libs/out-of-sync".into(),
                    sha: "1112223".into(),
                    state: SubmoduleState::OutOfSync,
                    describe: Some("heads/main".into()),
                },
                SubmoduleInfo {
                    path: "libs/conflict".into(),
                    sha: "9998887".into(),
                    state: SubmoduleState::Conflict,
                    describe: None,
                },
            ]
        );
    }

    #[tokio::test]
    async fn runs_gc_and_skips_non_lfs_and_no_submodule_repos() {
        let fixture = Fixture::new();
        assert_eq!(
            update_submodules(&mut Git::new(&fixture.work))
                .await
                .unwrap(),
            Outcome::succeeded("No submodules")
        );
        assert!(matches!(
            run_gc(&mut Git::new(&fixture.work), false).await.unwrap(),
            Outcome::Succeeded { message } if message.starts_with("Garbage collection finished")
        ));
        assert_eq!(
            lfs_prune(&mut Git::new(&fixture.work)).await.unwrap(),
            Outcome::skipped(SkipReason::NotFound, "Repository does not use Git LFS")
        );
    }
}
