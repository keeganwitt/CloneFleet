use serde::{Deserialize, Serialize};

use crate::actions::{ActionResult, Outcome, SkipReason, blocked_by_operation, plural};
use crate::git::{Git, GitError, failure_message};
use crate::remote_health::list_remotes;
use crate::remotes::rename_branch;
use crate::status::repo_status;
use crate::unpushed::list_stashes;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RestorableBranch {
    pub name: String,
    pub sha: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RestorableStash {
    pub sha: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum UndoAction {
    RestoreBranches {
        branches: Vec<RestorableBranch>,
    },
    RestoreStashes {
        stashes: Vec<RestorableStash>,
    },
    RestoreRemoteUrl {
        remote: String,
        previous_url: String,
        expected_url: String,
    },
    SwitchBranchBack {
        previous_branch: String,
        expected_branch: String,
    },
    RenameBranchBack {
        remote: String,
        from: String,
        to: String,
    },
}

pub async fn run_undo(mut git: Git, undo: &UndoAction) -> ActionResult {
    let outcome = match undo {
        UndoAction::RestoreBranches { branches } => restore_branches(&mut git, branches).await,
        UndoAction::RestoreStashes { stashes } => restore_stashes(&mut git, stashes).await,
        UndoAction::RestoreRemoteUrl {
            remote,
            previous_url,
            expected_url,
        } => restore_remote_url(&mut git, remote, previous_url, expected_url).await,
        UndoAction::SwitchBranchBack {
            previous_branch,
            expected_branch,
        } => switch_branch_back(&mut git, previous_branch, expected_branch).await,
        UndoAction::RenameBranchBack { remote, from, to } => {
            rename_branch(&mut git, remote, to, from).await
        }
    }
    .unwrap_or_else(|e| Outcome::failed(e.to_string()));
    ActionResult {
        outcome,
        follow_up: None,
        undo: None,
        commands: git.into_log(),
    }
}

async fn restore_branches(
    git: &mut Git,
    branches: &[RestorableBranch],
) -> Result<Outcome, GitError> {
    if branches.is_empty() {
        return Ok(Outcome::skipped(
            SkipReason::NotFound,
            "No branches to restore",
        ));
    }
    let mut restored = Vec::new();
    let mut skipped = Vec::new();
    let mut errors = Vec::new();

    for branch in branches {
        if branch.name.is_empty()
            || branch.name.starts_with('-')
            || branch.sha.is_empty()
            || branch.sha.starts_with('-')
        {
            errors.push(format!("Invalid branch or commit for {}", branch.name));
            continue;
        }
        let reference = format!("refs/heads/{}", branch.name);
        if git
            .succeeds(&["show-ref", "--verify", "--quiet", &reference])
            .await?
        {
            skipped.push(format!("{} already exists", branch.name));
            continue;
        }
        let object = format!("{}^{{commit}}", branch.sha);
        if !git.succeeds(&["cat-file", "-e", &object]).await? {
            errors.push(format!("Commit for {} is no longer available", branch.name));
            continue;
        }
        let created = git.run(&["branch", &branch.name, &branch.sha]).await?;
        if created.success() {
            restored.push(branch.name.clone());
        } else {
            errors.push(format!("{}: {}", branch.name, failure_message(&created)));
        }
    }

    if !errors.is_empty() {
        return Ok(Outcome::failed(errors.join("; ")));
    }
    if restored.is_empty() {
        return Ok(Outcome::skipped(
            SkipReason::AlreadyExists,
            skipped.join("; "),
        ));
    }
    let summary = if restored.len() == 1 {
        format!("Restored branch {}", restored[0])
    } else {
        format!("Restored {} branches", restored.len())
    };
    if skipped.is_empty() {
        Ok(Outcome::succeeded(summary))
    } else {
        Ok(Outcome::succeeded(format!(
            "{summary} (skipped: {})",
            skipped.join("; ")
        )))
    }
}

async fn restore_stashes(git: &mut Git, stashes: &[RestorableStash]) -> Result<Outcome, GitError> {
    if stashes.is_empty() {
        return Ok(Outcome::skipped(
            SkipReason::NotFound,
            "No stashes to restore",
        ));
    }
    let existing = list_stashes(git).await?;
    let mut restored = 0u32;
    let mut skipped = 0u32;
    let mut errors = Vec::new();

    for stash in stashes {
        if stash.sha.is_empty() || stash.sha.starts_with('-') {
            errors.push("Invalid stash commit".to_string());
            continue;
        }
        if existing.iter().any(|e| e.sha == stash.sha) {
            skipped += 1;
            continue;
        }
        let object = format!("{}^{{commit}}", stash.sha);
        if !git.succeeds(&["cat-file", "-e", &object]).await? {
            errors.push(format!(
                "Stash {} is no longer available",
                &stash.sha[..stash.sha.len().min(10)]
            ));
            continue;
        }
        let stored = git
            .run(&["stash", "store", "-m", &stash.message, &stash.sha])
            .await?;
        if stored.success() {
            restored += 1;
        } else {
            errors.push(failure_message(&stored));
        }
    }

    if !errors.is_empty() {
        return Ok(Outcome::failed(errors.join("; ")));
    }
    if restored == 0 {
        return Ok(Outcome::skipped(
            SkipReason::AlreadyExists,
            "Stash already exists",
        ));
    }
    let label = if restored == 1 {
        "Restored 1 stash".to_string()
    } else {
        format!("Restored {restored} stashes")
    };
    if skipped > 0 {
        Ok(Outcome::succeeded(format!(
            "{label} ({skipped} already present)"
        )))
    } else {
        Ok(Outcome::succeeded(label))
    }
}

async fn restore_remote_url(
    git: &mut Git,
    remote: &str,
    previous_url: &str,
    expected_url: &str,
) -> Result<Outcome, GitError> {
    if remote.starts_with('-') || previous_url.starts_with('-') || previous_url.is_empty() {
        return Ok(Outcome::failed("Invalid remote name or URL"));
    }
    let remotes = list_remotes(git).await?;
    let Some(current) = remotes.iter().find(|r| r.name == remote) else {
        return Ok(Outcome::skipped(
            SkipReason::NotFound,
            format!("No remote named {remote}"),
        ));
    };
    if current.fetch_url != expected_url {
        return Ok(Outcome::skipped(
            SkipReason::ChangedSinceReview,
            format!("{remote} URL changed since this action"),
        ));
    }
    let updated = git
        .run(&["remote", "set-url", remote, previous_url])
        .await?;
    Ok(if updated.success() {
        Outcome::succeeded(format!("{remote}: {expected_url} → {previous_url}"))
    } else {
        Outcome::failed(failure_message(&updated))
    })
}

async fn switch_branch_back(
    git: &mut Git,
    previous_branch: &str,
    expected_branch: &str,
) -> Result<Outcome, GitError> {
    if previous_branch.is_empty() || previous_branch.starts_with('-') {
        return Ok(Outcome::failed("Invalid branch name"));
    }
    let status = repo_status(git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(blocked);
    }
    if status.working_tree.branch.as_deref() != Some(expected_branch) {
        return Ok(Outcome::skipped(
            SkipReason::ChangedSinceReview,
            format!("Repository is no longer on {expected_branch}"),
        ));
    }
    let dirty = status.working_tree.tracked_changes + status.working_tree.conflicts;
    if dirty > 0 {
        return Ok(Outcome::skipped(
            SkipReason::UncommittedChanges,
            format!("{} with uncommitted changes", plural(dirty, "file")),
        ));
    }
    let reference = format!("refs/heads/{previous_branch}");
    if !git
        .succeeds(&["show-ref", "--verify", "--quiet", &reference])
        .await?
    {
        return Ok(Outcome::skipped(
            SkipReason::NotFound,
            format!("{previous_branch} no longer exists"),
        ));
    }
    let switched = git.run(&["switch", previous_branch]).await?;
    Ok(if switched.success() {
        Outcome::succeeded(format!("Switched back to {previous_branch}"))
    } else {
        Outcome::failed(failure_message(&switched))
    })
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::actions::{Action, run_action};
    use crate::cleanup::delete_branches;
    use crate::test_support::Fixture;
    use crate::unpushed::drop_stashes;

    #[tokio::test]
    async fn restores_deleted_branches_and_skips_when_recreated() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "--quiet", "-c", "feature"]);
        fixture.commit(&fixture.work, "f.txt", "hi\n", "feature work");
        let sha = fixture.git(&fixture.work, &["rev-parse", "HEAD"]);
        fixture.git(&fixture.work, &["switch", "--quiet", "main"]);

        let deleted = delete_branches(Git::new(&fixture.work), &["feature".into()], true)
            .await
            .unwrap();
        let undo = deleted.undo.expect("delete_branches should return undo");

        let restored = run_undo(Git::new(&fixture.work), &undo).await;
        assert!(matches!(restored.outcome, Outcome::Succeeded { .. }));
        assert_eq!(
            fixture.git(&fixture.work, &["rev-parse", "refs/heads/feature"]),
            sha
        );

        let second = run_undo(Git::new(&fixture.work), &undo).await;
        assert!(matches!(
            second.outcome,
            Outcome::Skipped {
                reason: SkipReason::AlreadyExists,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn restores_dropped_stashes() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("README.md"), "stashed\n").unwrap();
        fixture.git(&fixture.work, &["stash", "push", "-m", "keep me"]);
        let stashes = list_stashes(&mut Git::new(&fixture.work)).await.unwrap();
        let sha = stashes[0].sha.clone();

        let dropped = drop_stashes(Git::new(&fixture.work), std::slice::from_ref(&sha))
            .await
            .unwrap();
        let undo = dropped.undo.expect("drop_stashes should return undo");
        assert!(
            list_stashes(&mut Git::new(&fixture.work))
                .await
                .unwrap()
                .is_empty()
        );

        let restored = run_undo(Git::new(&fixture.work), &undo).await;
        assert!(matches!(restored.outcome, Outcome::Succeeded { .. }));
        let after = list_stashes(&mut Git::new(&fixture.work)).await.unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].sha, sha);
    }

    #[tokio::test]
    async fn restores_remote_url_only_if_unchanged() {
        let fixture = Fixture::new();
        let original = fixture.git(&fixture.work, &["remote", "get-url", "origin"]);
        let next = "https://example.com/new.git";
        let changed = run_action(
            Git::new(&fixture.work),
            &Action::SetRemoteUrl {
                remote: "origin".into(),
                url: next.into(),
            },
        )
        .await;
        let undo = changed.undo.expect("set_remote_url should return undo");

        let restored = run_undo(Git::new(&fixture.work), &undo).await;
        assert!(matches!(restored.outcome, Outcome::Succeeded { .. }));
        assert_eq!(
            fixture.git(&fixture.work, &["remote", "get-url", "origin"]),
            original
        );

        let stale = run_undo(Git::new(&fixture.work), &undo).await;
        assert!(matches!(
            stale.outcome,
            Outcome::Skipped {
                reason: SkipReason::ChangedSinceReview,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn switches_branch_back_and_guards_against_later_moves() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "--quiet", "-c", "feature"]);
        let checked_out = run_action(Git::new(&fixture.work), &Action::CheckoutDefault).await;
        let undo = checked_out
            .undo
            .expect("checkout_default should return undo");
        assert_eq!(
            fixture.git(&fixture.work, &["branch", "--show-current"]),
            "main"
        );

        let restored = run_undo(Git::new(&fixture.work), &undo).await;
        assert!(matches!(restored.outcome, Outcome::Succeeded { .. }));
        assert_eq!(
            fixture.git(&fixture.work, &["branch", "--show-current"]),
            "feature"
        );

        let stale = run_undo(Git::new(&fixture.work), &undo).await;
        assert!(matches!(
            stale.outcome,
            Outcome::Skipped {
                reason: SkipReason::ChangedSinceReview,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn renames_branch_back() {
        let fixture = Fixture::new();
        let renamed = run_action(
            Git::new(&fixture.work),
            &Action::RenameBranch {
                remote: "origin".into(),
                from: "main".into(),
                to: "trunk".into(),
            },
        )
        .await;
        let undo = renamed.undo.expect("rename_branch should return undo");
        assert_eq!(
            fixture.git(&fixture.work, &["branch", "--show-current"]),
            "trunk"
        );

        let restored = run_undo(Git::new(&fixture.work), &undo).await;
        assert!(matches!(restored.outcome, Outcome::Succeeded { .. }));
        assert_eq!(
            fixture.git(&fixture.work, &["branch", "--show-current"]),
            "main"
        );
    }
}
