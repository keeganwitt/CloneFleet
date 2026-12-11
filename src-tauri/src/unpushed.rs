use std::path::PathBuf;

use serde::Serialize;

use crate::actions::{ActionResult, Outcome, SkipReason, blocked_by_operation};
use crate::branches::{Merged, RepoContext, fetch_remotes, merge_evidence, worktree_dirty};
use crate::cleanup::{CleanupResult, ItemOutcome};
use crate::diff::{FileDiff, build_file_diffs};
use crate::git::{Git, GitError, failure_message};
use crate::status::repo_status;
use crate::undo::{RestorableStash, UndoAction};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UnpushedBranch {
    pub name: String,
    pub upstream: Option<String>,
    pub upstream_gone: bool,
    pub commits: u32,
    pub last_commit_unix: i64,
    pub merged: Option<Merged>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashEntry {
    pub index: usize,
    pub sha: String,
    pub created_unix: i64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UnpushedReport {
    pub has_remotes: bool,
    pub branches: Vec<UnpushedBranch>,
    pub stashes: Vec<StashEntry>,
    pub dirty_worktrees: Vec<PathBuf>,
    pub warnings: Vec<String>,
}

pub fn parse_stash_list(output: &str) -> Vec<StashEntry> {
    output
        .lines()
        .filter_map(|line| {
            let mut fields = line.splitn(3, '\0');
            let sha = fields.next()?.to_string();
            let created_unix = fields.next()?.parse().unwrap_or(0);
            let message = fields.next()?.to_string();
            Some((sha, created_unix, message))
        })
        .enumerate()
        .map(|(index, (sha, created_unix, message))| StashEntry {
            index,
            sha,
            created_unix,
            message,
        })
        .collect()
}

pub async fn list_stashes(git: &mut Git) -> Result<Vec<StashEntry>, GitError> {
    let output = git
        .run_ok(&["stash", "list", "--format=%H%x00%ct%x00%gs"])
        .await?;
    Ok(parse_stash_list(&output))
}

pub async fn analyze_unpushed(git: &mut Git, fetch: bool) -> Result<UnpushedReport, GitError> {
    let mut warnings = Vec::new();
    if fetch {
        fetch_remotes(git, &mut warnings).await?;
    }
    let has_remotes = !git.run_ok(&["remote"]).await?.trim().is_empty();
    let context = RepoContext::load(git).await?;

    let mut branches = Vec::new();
    for raw in &context.branches {
        let branch_ref = format!("refs/heads/{}", raw.name);
        let commits: u32 = git
            .run_ok(&[
                "rev-list",
                "--count",
                &branch_ref,
                "--not",
                "--remotes",
                "--",
            ])
            .await?
            .trim()
            .parse()
            .unwrap_or(0);
        if commits == 0 {
            continue;
        }
        let other_bases: Vec<String> = context
            .bases
            .iter()
            .filter(|base| **base != raw.name)
            .cloned()
            .collect();
        branches.push(UnpushedBranch {
            name: raw.name.clone(),
            upstream: raw.upstream.clone(),
            upstream_gone: raw.upstream_gone,
            commits,
            last_commit_unix: raw.last_commit_unix,
            merged: merge_evidence(git, &raw.name, &other_bases).await?,
        });
    }

    let mut dirty_worktrees = Vec::new();
    for worktree in &context.worktrees {
        if !worktree.prunable && !worktree.bare && worktree_dirty(git, worktree).await? {
            dirty_worktrees.push(worktree.path.clone());
        }
    }

    Ok(UnpushedReport {
        has_remotes,
        branches,
        stashes: list_stashes(git).await?,
        dirty_worktrees,
        warnings,
    })
}

pub async fn drop_stashes(mut git: Git, shas: &[String]) -> Result<CleanupResult, GitError> {
    let stashes = list_stashes(&mut git).await?;
    let mut targets: Vec<&StashEntry> = stashes.iter().filter(|s| shas.contains(&s.sha)).collect();
    // Dropping stash@{n} renumbers every later entry, so drop from the highest index down.
    targets.sort_by_key(|stash| std::cmp::Reverse(stash.index));

    let mut items = Vec::with_capacity(shas.len());
    let mut restorable = Vec::new();
    for stash in targets {
        let reference = format!("stash@{{{}}}", stash.index);
        let dropped = git.run(&["stash", "drop", "--quiet", &reference]).await?;
        let outcome = if dropped.success() {
            restorable.push(RestorableStash {
                sha: stash.sha.clone(),
                message: stash.message.clone(),
            });
            Outcome::succeeded(format!(
                "Dropped {} ({})",
                stash.message,
                &stash.sha[..stash.sha.len().min(10)]
            ))
        } else {
            Outcome::failed(failure_message(&dropped))
        };
        items.push(ItemOutcome {
            item: stash.sha.clone(),
            outcome,
        });
    }
    for sha in shas {
        if !stashes.iter().any(|s| &s.sha == sha) {
            items.push(ItemOutcome {
                item: sha.clone(),
                outcome: Outcome::skipped(SkipReason::NotFound, "Stash no longer exists"),
            });
        }
    }
    Ok(CleanupResult {
        items,
        undo: (!restorable.is_empty()).then_some(UndoAction::RestoreStashes {
            stashes: restorable,
        }),
        commands: git.into_log(),
    })
}

fn stash_action_result(outcome: Outcome, git: Git) -> ActionResult {
    ActionResult {
        outcome,
        follow_up: None,
        undo: None,
        commands: git.into_log(),
    }
}

pub async fn stash_diff(git: &mut Git, sha: &str) -> Result<Vec<FileDiff>, GitError> {
    let stashes = list_stashes(git).await?;
    let Some(stash) = stashes.iter().find(|s| s.sha == sha) else {
        return Err(GitError::Failed {
            args: "stash show".into(),
            message: "Stash no longer exists".into(),
        });
    };
    let reference = format!("stash@{{{}}}", stash.index);

    let numstat = git
        .run(&[
            "stash",
            "show",
            "--include-untracked",
            "--no-color",
            "-M",
            "--numstat",
            "-z",
            &reference,
        ])
        .await?;
    let (numstat_out, patch_out) = if numstat.success() {
        let patch = git
            .run_ok(&[
                "stash",
                "show",
                "--include-untracked",
                "-p",
                "--no-color",
                "--no-ext-diff",
                "-M",
                &reference,
            ])
            .await?;
        (numstat.stdout, patch)
    } else {
        let numstat_fallback = git
            .run_ok(&[
                "stash",
                "show",
                "--no-color",
                "-M",
                "--numstat",
                "-z",
                &reference,
            ])
            .await?;
        let patch_fallback = git
            .run_ok(&[
                "stash",
                "show",
                "-p",
                "--no-color",
                "--no-ext-diff",
                "-M",
                &reference,
            ])
            .await?;
        (numstat_fallback, patch_fallback)
    };
    Ok(build_file_diffs(&numstat_out, &patch_out))
}

pub async fn stash_apply(mut git: Git, sha: &str, pop: bool) -> Result<ActionResult, GitError> {
    let status = repo_status(&mut git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(stash_action_result(blocked, git));
    }
    let stashes = list_stashes(&mut git).await?;
    let Some(stash) = stashes.iter().find(|s| s.sha == sha) else {
        return Ok(stash_action_result(
            Outcome::skipped(SkipReason::NotFound, "Stash no longer exists"),
            git,
        ));
    };
    let reference = format!("stash@{{{}}}", stash.index);
    let subcmd = if pop { "pop" } else { "apply" };
    let record = git.run(&["stash", subcmd, &reference]).await?;
    let outcome = if record.success() {
        let verb = if pop { "Popped" } else { "Applied" };
        Outcome::succeeded(format!("{verb} {}", stash.message))
    } else {
        Outcome::failed(failure_message(&record))
    };
    Ok(stash_action_result(outcome, git))
}

pub async fn stash_branch(mut git: Git, sha: &str, branch: &str) -> Result<ActionResult, GitError> {
    let branch = branch.trim();
    if branch.is_empty() || branch.starts_with('-') {
        return Ok(stash_action_result(
            Outcome::failed("A valid branch name is required"),
            git,
        ));
    }
    let status = repo_status(&mut git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(stash_action_result(blocked, git));
    }
    let stashes = list_stashes(&mut git).await?;
    let Some(stash) = stashes.iter().find(|s| s.sha == sha) else {
        return Ok(stash_action_result(
            Outcome::skipped(SkipReason::NotFound, "Stash no longer exists"),
            git,
        ));
    };
    let reference = format!("stash@{{{}}}", stash.index);
    let record = git.run(&["stash", "branch", branch, &reference]).await?;
    let outcome = if record.success() {
        Outcome::succeeded(format!("Created branch {branch} from {}", stash.message))
    } else {
        Outcome::failed(failure_message(&record))
    };
    Ok(stash_action_result(outcome, git))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::branches::MergeEvidence;
    use crate::test_support::Fixture;

    fn stash(fixture: &Fixture, contents: &str, message: &str) {
        fs::write(fixture.work.join("README.md"), contents).unwrap();
        fixture.git(&fixture.work, &["stash", "push", "--quiet", "-m", message]);
    }

    fn stash_messages(fixture: &Fixture) -> Vec<String> {
        fixture
            .git(&fixture.work, &["stash", "list", "--format=%gs"])
            .lines()
            .map(str::to_string)
            .collect()
    }

    #[test]
    fn parses_stash_list() {
        let output =
            "aaa\x001700000000\x00On main: first\nbbb\x001600000000\x00WIP on x: 123 msg\n";
        assert_eq!(
            parse_stash_list(output),
            vec![
                StashEntry {
                    index: 0,
                    sha: "aaa".into(),
                    created_unix: 1_700_000_000,
                    message: "On main: first".into(),
                },
                StashEntry {
                    index: 1,
                    sha: "bbb".into(),
                    created_unix: 1_600_000_000,
                    message: "WIP on x: 123 msg".into(),
                },
            ]
        );
    }

    #[tokio::test]
    async fn clean_pushed_repository_has_nothing_unpushed() {
        let fixture = Fixture::new();
        let report = analyze_unpushed(&mut Git::new(&fixture.work), false)
            .await
            .unwrap();
        assert_eq!(
            report,
            UnpushedReport {
                has_remotes: true,
                branches: vec![],
                stashes: vec![],
                dirty_worktrees: vec![],
                warnings: vec![],
            }
        );
    }

    #[tokio::test]
    async fn finds_unpushed_branches_stashes_and_dirty_worktrees() {
        let fixture = Fixture::new();
        let work = &fixture.work;
        fixture.commit(work, "main.txt", "m\n", "unpushed on main");
        fixture.git(work, &["switch", "--quiet", "-c", "local-only"]);
        fixture.commit(work, "a.txt", "a\n", "a");
        fixture.commit(work, "b.txt", "b\n", "b");
        fixture.git(work, &["switch", "--quiet", "-c", "pushed", "origin/main"]);
        fixture.commit(work, "p.txt", "p\n", "p");
        fixture.git(work, &["push", "--quiet", "-u", "origin", "pushed"]);

        fixture.git(
            work,
            &["switch", "--quiet", "-c", "squashed", "origin/main"],
        );
        fixture.commit(work, "s1.txt", "1\n", "s1");
        fixture.commit(work, "s2.txt", "2\n", "s2");
        fixture.git(&fixture.seed, &["fetch", "--quiet", "origin"]);
        fixture.git(work, &["push", "--quiet", "-u", "origin", "squashed"]);
        fixture.git(&fixture.seed, &["fetch", "--quiet", "origin"]);
        fixture.git(&fixture.seed, &["merge", "--squash", "origin/squashed"]);
        fixture.git(&fixture.seed, &["commit", "--quiet", "-m", "squash"]);
        fixture.git(&fixture.seed, &["push", "--quiet", "origin", "main"]);
        fixture.git(work, &["push", "--quiet", "origin", "--delete", "squashed"]);

        fixture.git(work, &["switch", "--quiet", "main"]);
        stash(&fixture, "stashed\n", "keep me");
        fs::write(work.join("untracked.txt"), "x").unwrap();
        let linked = fixture.root().join("linked");
        fixture.git(
            work,
            &[
                "worktree",
                "add",
                "--quiet",
                linked.to_str().unwrap(),
                "pushed",
            ],
        );

        let report = analyze_unpushed(&mut Git::new(work), true).await.unwrap();
        let mut summary: Vec<(&str, u32, Option<MergeEvidence>)> = report
            .branches
            .iter()
            .map(|b| {
                (
                    b.name.as_str(),
                    b.commits,
                    b.merged.as_ref().map(|m| m.evidence),
                )
            })
            .collect();
        summary.sort_by_key(|(name, _, _)| *name);
        assert_eq!(
            summary,
            vec![
                ("local-only", 3, None),
                ("main", 1, None),
                ("squashed", 2, Some(MergeEvidence::Squashed)),
            ]
        );
        let squashed = report
            .branches
            .iter()
            .find(|b| b.name == "squashed")
            .unwrap();
        assert!(squashed.upstream_gone);
        assert_eq!(report.stashes.len(), 1);
        assert_eq!(report.stashes[0].message, "On main: keep me");
        assert_eq!(report.dirty_worktrees.len(), 1);
        assert!(report.dirty_worktrees[0].ends_with("work"));
    }

    #[tokio::test]
    async fn drops_selected_stashes_by_sha_regardless_of_order() {
        let fixture = Fixture::new();
        stash(&fixture, "1\n", "oldest");
        stash(&fixture, "2\n", "middle");
        stash(&fixture, "3\n", "newest");
        let stashes = list_stashes(&mut Git::new(&fixture.work)).await.unwrap();
        let sha = |message: &str| {
            stashes
                .iter()
                .find(|s| s.message.ends_with(message))
                .unwrap()
                .sha
                .clone()
        };

        let result = drop_stashes(
            Git::new(&fixture.work),
            &[sha("newest"), sha("oldest"), "missing".into()],
        )
        .await
        .unwrap();
        assert_eq!(stash_messages(&fixture), vec!["On main: middle"]);
        let outcomes: Vec<&Outcome> = result.items.iter().map(|i| &i.outcome).collect();
        assert!(
            matches!(outcomes[0], Outcome::Succeeded { message } if message.starts_with("Dropped On main: oldest"))
        );
        assert!(
            matches!(outcomes[1], Outcome::Succeeded { message } if message.starts_with("Dropped On main: newest"))
        );
        assert_eq!(
            outcomes[2],
            &Outcome::skipped(SkipReason::NotFound, "Stash no longer exists")
        );
    }

    #[tokio::test]
    async fn shows_stash_diff_including_untracked_files() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("README.md"), "stashed\n").unwrap();
        fs::write(fixture.work.join("extra.txt"), "new\n").unwrap();
        fixture.git(
            &fixture.work,
            &["stash", "push", "--include-untracked", "-m", "with extra"],
        );

        let stashes = list_stashes(&mut Git::new(&fixture.work)).await.unwrap();
        let files = stash_diff(&mut Git::new(&fixture.work), &stashes[0].sha)
            .await
            .unwrap();
        assert!(
            files
                .iter()
                .any(|f| f.path == "README.md" && f.patch.contains("+stashed"))
        );
        assert!(
            files
                .iter()
                .any(|f| f.path == "extra.txt" && f.patch.contains("+new"))
        );
    }

    #[tokio::test]
    async fn applies_pops_and_branches_from_stashes() {
        let fixture = Fixture::new();
        stash(&fixture, "applied\n", "first");
        let stashes = list_stashes(&mut Git::new(&fixture.work)).await.unwrap();
        let sha = stashes[0].sha.clone();

        let applied = stash_apply(Git::new(&fixture.work), &sha, false)
            .await
            .unwrap();
        assert!(matches!(applied.outcome, Outcome::Succeeded { .. }));
        assert_eq!(
            fs::read_to_string(fixture.work.join("README.md")).unwrap(),
            "applied\n"
        );
        assert_eq!(stash_messages(&fixture).len(), 1);

        fixture.git(&fixture.work, &["restore", "README.md"]);
        let branched = stash_branch(Git::new(&fixture.work), &sha, "from-stash")
            .await
            .unwrap();
        assert!(matches!(branched.outcome, Outcome::Succeeded { .. }));
        assert_eq!(
            fixture.git(&fixture.work, &["branch", "--show-current"]),
            "from-stash"
        );
        assert!(stash_messages(&fixture).is_empty());

        stash(&fixture, "popped\n", "second");
        let stashes = list_stashes(&mut Git::new(&fixture.work)).await.unwrap();
        let popped = stash_apply(Git::new(&fixture.work), &stashes[0].sha, true)
            .await
            .unwrap();
        assert!(matches!(popped.outcome, Outcome::Succeeded { .. }));
        assert!(stash_messages(&fixture).is_empty());
        assert_eq!(
            fs::read_to_string(fixture.work.join("README.md")).unwrap(),
            "popped\n"
        );
    }

    #[tokio::test]
    async fn handles_branch_sharing_name_with_a_path() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "--quiet", "-c", "dev"]);
        fs::create_dir(fixture.work.join("dev")).unwrap();
        fixture.commit(&fixture.work, "dev/file.txt", "hello\n", "add dev dir");

        let report = analyze_unpushed(&mut Git::new(&fixture.work), false)
            .await
            .unwrap();
        assert_eq!(report.branches.len(), 1);
        assert_eq!(report.branches[0].name, "dev");
        assert_eq!(report.branches[0].commits, 1);
    }
}
