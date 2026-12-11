use serde::{Deserialize, Serialize};

use crate::changes::list_changes;
use crate::fork::{PushPlan, push, push_branch, rebase_fork};
use crate::git::{CommandRecord, Git, GitError, failure_message};
use crate::maintenance::{lfs_prune, lfs_pull, run_gc, update_submodules};
use crate::remotes::{fetch_all, rename_branch, sync_default_branch};
use crate::status::{
    InProgressOperation, RepoStatus, default_branch, detect_operation, repo_status,
};
use crate::undo::UndoAction;

pub const STASH_MESSAGE: &str = "Stashed by CloneFleet";

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PullStrategy {
    #[default]
    FastForwardOnly,
    Rebase,
    Merge,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Action {
    CheckoutDefault,
    Pull {
        #[serde(default)]
        strategy: PullStrategy,
    },
    SwitchBranch {
        branch: String,
    },
    CreateBranch {
        name: String,
        #[serde(default)]
        from: Option<String>,
    },
    RebaseOnto {
        target: String,
        #[serde(default)]
        allow_conflicts: bool,
    },
    MergeBranch {
        target: String,
        #[serde(default)]
        allow_conflicts: bool,
    },
    AbortOperation,
    ContinueOperation,
    SkipOperation,
    UpdateSubmodules,
    RunGc {
        #[serde(default)]
        aggressive: bool,
    },
    LfsPull,
    LfsPrune,
    Stash {
        #[serde(default)]
        message: Option<String>,
        #[serde(default)]
        include_untracked: bool,
    },
    Commit {
        message: String,
        #[serde(default)]
        include_untracked: bool,
        #[serde(default)]
        staged_only: bool,
    },
    RebaseFork,
    Push {
        plan: PushPlan,
    },
    PushBranch {
        #[serde(default)]
        branch: Option<String>,
        #[serde(default)]
        set_upstream: bool,
    },
    Fetch,
    SyncDefaultBranch,
    RenameBranch {
        remote: String,
        from: String,
        to: String,
    },
    SetRemoteUrl {
        remote: String,
        url: String,
    },
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SkipReason {
    UncommittedChanges,
    OperationInProgress,
    DetachedHead,
    NoUpstream,
    NoDefaultBranch,
    Protected,
    NotMerged,
    WorktreeDirty,
    WorktreeLocked,
    NotFound,
    NoUpstreamRemote,
    NotOnDefaultBranch,
    NoRemote,
    AlreadyExists,
    Cancelled,
    NotIgnored,
    NotArtifact,
    ContainsRepository,
    TierHidden,
    ChangedSinceReview,
    NotRepositoryRoot,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum Outcome {
    Succeeded {
        message: String,
    },
    Skipped {
        reason: SkipReason,
        message: String,
    },
    Failed {
        message: String,
        reason: Option<FailureReason>,
    },
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FailureReason {
    AuthenticationRequired,
    HostKeyUnverified,
    RepositoryNotFound,
    NetworkUnreachable,
    TimedOut,
}

pub fn classify_failure(message: &str) -> Option<FailureReason> {
    let text = message.to_lowercase();
    let any = |needles: &[&str]| needles.iter().any(|n| text.contains(n));
    if any(&["host key verification failed"]) {
        Some(FailureReason::HostKeyUnverified)
    } else if any(&[
        "authentication failed",
        "could not read username",
        "could not read password",
        "terminal prompts disabled",
        "permission denied (publickey",
        "http basic: access denied",
        "invalid username or password",
        "returned error: 401",
        "returned error: 403",
    ]) || (text.contains("permission to ") && text.contains(" denied"))
    {
        Some(FailureReason::AuthenticationRequired)
    } else if any(&[
        "repository not found",
        "does not appear to be a git repository",
        "returned error: 404",
        "could not be found or you don't have permission",
    ]) {
        Some(FailureReason::RepositoryNotFound)
    } else if any(&["timed out after"]) {
        Some(FailureReason::TimedOut)
    } else if any(&[
        "could not resolve host",
        "connection timed out",
        "connection refused",
        "network is unreachable",
        "failed to connect",
        "operation timed out",
    ]) {
        Some(FailureReason::NetworkUnreachable)
    } else {
        None
    }
}

impl Outcome {
    pub(crate) fn succeeded(message: impl Into<String>) -> Self {
        Self::Succeeded {
            message: message.into(),
        }
    }

    pub(crate) fn skipped(reason: SkipReason, message: impl Into<String>) -> Self {
        Self::Skipped {
            reason,
            message: message.into(),
        }
    }

    pub(crate) fn failed(message: impl Into<String>) -> Self {
        let message = message.into();
        Self::Failed {
            reason: classify_failure(&message),
            message,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    pub outcome: Outcome,
    pub follow_up: Option<Action>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub undo: Option<UndoAction>,
    pub commands: Vec<CommandRecord>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoSummary {
    #[serde(flatten)]
    pub status: RepoStatus,
    pub default_branch: Option<String>,
    pub main_branches: Vec<String>,
    pub default_overridden: bool,
    pub has_remotes: bool,
}

pub async fn summarize(git: &mut Git) -> Result<RepoSummary, GitError> {
    let status = repo_status(git).await?;
    let has_remotes = !git.run_ok(&["remote"]).await?.trim().is_empty();
    let default_branch = default_branch(git).await?.map(|b| b.name);
    let settings = git.branch_settings();
    let main_branches = match &default_branch {
        Some(primary) => settings.main_branches(primary),
        None => settings.additional.clone(),
    };
    Ok(RepoSummary {
        status,
        default_overridden: !settings.is_empty(),
        default_branch,
        main_branches,
        has_remotes,
    })
}

pub fn cancelled() -> ActionResult {
    ActionResult {
        outcome: Outcome::skipped(SkipReason::Cancelled, "Cancelled before it started"),
        follow_up: None,
        undo: None,
        commands: Vec::new(),
    }
}

pub async fn run_action(mut git: Git, action: &Action) -> ActionResult {
    let alone = |outcome: Result<Outcome, GitError>| outcome.map(|o| (o, None, None));
    let with_undo = |outcome: Result<(Outcome, Option<UndoAction>), GitError>| {
        outcome.map(|(o, u)| (o, None, u))
    };
    let with_follow_up =
        |outcome: Result<(Outcome, Option<Action>), GitError>| outcome.map(|(o, f)| (o, f, None));
    let (outcome, follow_up, undo) = match action {
        Action::CheckoutDefault => with_undo(checkout_default(&mut git).await),
        Action::Pull { strategy } => alone(pull(&mut git, *strategy).await),
        Action::SwitchBranch { branch } => with_undo(switch_branch(&mut git, branch).await),
        Action::CreateBranch { name, from } => {
            alone(create_branch(&mut git, name, from.as_deref()).await)
        }
        Action::RebaseOnto {
            target,
            allow_conflicts,
        } => alone(rebase_onto(&mut git, target, *allow_conflicts).await),
        Action::MergeBranch {
            target,
            allow_conflicts,
        } => alone(merge_branch(&mut git, target, *allow_conflicts).await),
        Action::AbortOperation => alone(abort_operation(&mut git).await),
        Action::ContinueOperation => alone(continue_operation(&mut git).await),
        Action::SkipOperation => alone(skip_operation(&mut git).await),
        Action::UpdateSubmodules => alone(update_submodules(&mut git).await),
        Action::RunGc { aggressive } => alone(run_gc(&mut git, *aggressive).await),
        Action::LfsPull => alone(lfs_pull(&mut git).await),
        Action::LfsPrune => alone(lfs_prune(&mut git).await),
        Action::Stash {
            message,
            include_untracked,
        } => alone(stash(&mut git, message.as_deref(), *include_untracked).await),
        Action::Commit {
            message,
            include_untracked,
            staged_only,
        } => alone(commit(&mut git, message, *include_untracked, *staged_only).await),
        Action::RebaseFork => with_follow_up(
            rebase_fork(&mut git)
                .await
                .map(|(outcome, plan)| (outcome, plan.map(|plan| Action::Push { plan }))),
        ),
        Action::Push { plan } => alone(push(&mut git, plan).await),
        Action::PushBranch {
            branch,
            set_upstream,
        } => alone(push_branch(&mut git, branch.as_deref(), *set_upstream).await),
        Action::Fetch => with_follow_up(fetch_all(&mut git).await),
        Action::SyncDefaultBranch => with_follow_up(sync_default_branch(&mut git).await),
        Action::SetRemoteUrl { remote, url } => {
            with_undo(crate::remote_health::set_remote_url_with_undo(&mut git, remote, url).await)
        }
        Action::RenameBranch { remote, from, to } => with_undo(
            rename_branch(&mut git, remote, from, to)
                .await
                .map(|outcome| {
                    let undo = matches!(outcome, Outcome::Succeeded { .. }).then(|| {
                        UndoAction::RenameBranchBack {
                            remote: remote.clone(),
                            from: from.clone(),
                            to: to.clone(),
                        }
                    });
                    (outcome, undo)
                }),
        ),
    }
    .unwrap_or_else(|e| (Outcome::failed(e.to_string()), None, None));
    ActionResult {
        outcome,
        follow_up,
        undo,
        commands: git.into_log(),
    }
}

pub(crate) fn blocked_by_operation(status: &RepoStatus) -> Option<Outcome> {
    status.operation.map(|op| {
        Outcome::skipped(
            SkipReason::OperationInProgress,
            format!("Repository is in the middle of {}", op.describe()),
        )
    })
}

pub(crate) fn plural(count: u32, noun: &str) -> String {
    if count == 1 {
        format!("1 {noun}")
    } else {
        format!("{count} {noun}s")
    }
}

async fn checkout_default(git: &mut Git) -> Result<(Outcome, Option<UndoAction>), GitError> {
    let status = repo_status(git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok((blocked, None));
    }
    let Some(default) = default_branch(git).await? else {
        return Ok((
            Outcome::skipped(
                SkipReason::NoDefaultBranch,
                "Could not determine the default branch",
            ),
            None,
        ));
    };
    let tree = &status.working_tree;
    let previous = tree.branch.clone();
    if previous.as_deref() == Some(default.name.as_str()) {
        return Ok((
            Outcome::succeeded(format!("Already on {}", default.name)),
            None,
        ));
    }
    let dirty = tree.tracked_changes + tree.conflicts;
    if dirty > 0 {
        return Ok((
            Outcome::skipped(
                SkipReason::UncommittedChanges,
                format!("{} with uncommitted changes", plural(dirty, "file")),
            ),
            None,
        ));
    }

    let local_ref = format!("refs/heads/{}", default.name);
    let switch = if git
        .succeeds(&["show-ref", "--verify", "--quiet", &local_ref])
        .await?
    {
        git.run(&["switch", &default.name]).await?
    } else if let Some(remote) = &default.remote {
        let tracking = format!("{remote}/{}", default.name);
        git.run(&["switch", "--create", &default.name, "--track", &tracking])
            .await?
    } else {
        return Ok((
            Outcome::failed(format!("Branch {} does not exist", default.name)),
            None,
        ));
    };

    Ok(if switch.success() {
        let undo = previous.map(|previous_branch| UndoAction::SwitchBranchBack {
            previous_branch,
            expected_branch: default.name.clone(),
        });
        (
            Outcome::succeeded(format!("Switched to {}", default.name)),
            undo,
        )
    } else {
        (Outcome::failed(failure_message(&switch)), None)
    })
}

async fn pull(git: &mut Git, strategy: PullStrategy) -> Result<Outcome, GitError> {
    let status = repo_status(git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(blocked);
    }
    let Some(branch) = status.working_tree.branch else {
        return Ok(Outcome::skipped(
            SkipReason::DetachedHead,
            "HEAD is detached",
        ));
    };
    if status.working_tree.upstream.is_none() {
        return Ok(Outcome::skipped(
            SkipReason::NoUpstream,
            format!("{branch} has no upstream branch"),
        ));
    }

    let before = git.run_ok(&["rev-parse", "HEAD"]).await?;
    let args: &[&str] = match strategy {
        PullStrategy::FastForwardOnly => &[
            "pull",
            "--no-rebase",
            "--ff-only",
            "--no-autostash",
            "--prune",
        ],
        PullStrategy::Rebase => &["pull", "--rebase", "--no-autostash", "--prune"],
        PullStrategy::Merge => &[
            "pull",
            "--no-rebase",
            "--no-edit",
            "--no-autostash",
            "--prune",
        ],
    };
    let pulled = git.run(args).await?;
    if !pulled.success() {
        let message = failure_message(&pulled);
        return Ok(Outcome::failed(
            if strategy == PullStrategy::FastForwardOnly
                && message.contains("Not possible to fast-forward")
            {
                format!("{branch} has diverged from its upstream; fast-forward is not possible")
            } else {
                message
            },
        ));
    }
    let after = git.run_ok(&["rev-parse", "HEAD"]).await?;
    if before == after {
        return Ok(Outcome::succeeded("Already up to date"));
    }
    let range = format!("{}..{}", before.trim(), after.trim());
    let count: u32 = git
        .run_ok(&["rev-list", "--count", &range])
        .await?
        .trim()
        .parse()
        .unwrap_or(0);
    let message = match strategy {
        PullStrategy::FastForwardOnly => {
            format!("Fast-forwarded {branch} by {}", plural(count, "commit"))
        }
        PullStrategy::Rebase => format!("Rebased {branch} onto upstream"),
        PullStrategy::Merge => format!("Merged upstream into {branch}"),
    };
    Ok(Outcome::succeeded(message))
}

async fn switch_branch(
    git: &mut Git,
    branch: &str,
) -> Result<(Outcome, Option<UndoAction>), GitError> {
    let branch = branch.trim();
    if branch.is_empty() || branch.starts_with('-') {
        return Ok((Outcome::failed("A valid branch name is required"), None));
    }
    let status = repo_status(git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok((blocked, None));
    }
    let previous = status.working_tree.branch.clone();
    if previous.as_deref() == Some(branch) {
        return Ok((Outcome::succeeded(format!("Already on {branch}")), None));
    }
    let dirty = status.working_tree.tracked_changes + status.working_tree.conflicts;
    if dirty > 0 {
        return Ok((
            Outcome::skipped(
                SkipReason::UncommittedChanges,
                format!("{} with uncommitted changes", plural(dirty, "file")),
            ),
            None,
        ));
    }
    let switched = git.run(&["switch", branch]).await?;
    Ok(if switched.success() {
        let undo = previous.map(|previous_branch| UndoAction::SwitchBranchBack {
            previous_branch,
            expected_branch: branch.to_string(),
        });
        (Outcome::succeeded(format!("Switched to {branch}")), undo)
    } else {
        (Outcome::failed(failure_message(&switched)), None)
    })
}

async fn create_branch(git: &mut Git, name: &str, from: Option<&str>) -> Result<Outcome, GitError> {
    let name = name.trim();
    if name.is_empty() || name.starts_with('-') {
        return Ok(Outcome::failed("A valid branch name is required"));
    }
    let from = from.map(str::trim).filter(|s| !s.is_empty());
    if from.is_some_and(|f| f.starts_with('-')) {
        return Ok(Outcome::failed("Invalid base ref"));
    }
    let status = repo_status(git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(blocked);
    }
    let mut args = vec!["switch", "--create", name];
    if let Some(base) = from {
        args.push(base);
    }
    let created = git.run(&args).await?;
    Ok(if created.success() {
        Outcome::succeeded(format!("Created and switched to {name}"))
    } else {
        Outcome::failed(failure_message(&created))
    })
}

async fn rebase_onto(
    git: &mut Git,
    target: &str,
    allow_conflicts: bool,
) -> Result<Outcome, GitError> {
    let target = target.trim();
    if target.is_empty() || target.starts_with('-') {
        return Ok(Outcome::failed("A valid rebase target is required"));
    }
    let status = repo_status(git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(blocked);
    }
    let dirty = status.working_tree.tracked_changes + status.working_tree.conflicts;
    if dirty > 0 {
        return Ok(Outcome::skipped(
            SkipReason::UncommittedChanges,
            format!("{} with uncommitted changes", plural(dirty, "file")),
        ));
    }
    let current = status
        .working_tree
        .branch
        .as_deref()
        .unwrap_or("HEAD")
        .to_string();
    let before = git.run_ok(&["rev-parse", "HEAD"]).await?;
    let rebased = git
        .run(&[
            "-c",
            "rebase.autoStash=false",
            "-c",
            "rebase.updateRefs=false",
            "rebase",
            "--quiet",
            target,
        ])
        .await?;
    if !rebased.success() {
        let git_dir = git.run_ok(&["rev-parse", "--absolute-git-dir"]).await?;
        if detect_operation(git_dir.trim().as_ref()) == Some(InProgressOperation::Rebase) {
            if !allow_conflicts {
                git.run(&["rebase", "--abort"]).await?;
                return Ok(Outcome::failed(format!(
                    "Rebasing onto {target} hit conflicts and was aborted; nothing changed"
                )));
            }
            return Ok(Outcome::failed(format!(
                "Rebasing {current} onto {target} hit conflicts; resolve them or abort"
            )));
        }
        return Ok(Outcome::failed(failure_message(&rebased)));
    }
    let after = git.run_ok(&["rev-parse", "HEAD"]).await?;
    if before.trim() == after.trim() {
        Ok(Outcome::succeeded(format!(
            "{current} is already up to date with {target}"
        )))
    } else {
        Ok(Outcome::succeeded(format!(
            "Rebased {current} onto {target}"
        )))
    }
}

async fn merge_branch(
    git: &mut Git,
    target: &str,
    allow_conflicts: bool,
) -> Result<Outcome, GitError> {
    let target = target.trim();
    if target.is_empty() || target.starts_with('-') {
        return Ok(Outcome::failed("A valid merge target is required"));
    }
    let status = repo_status(git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(blocked);
    }
    let dirty = status.working_tree.tracked_changes + status.working_tree.conflicts;
    if dirty > 0 {
        return Ok(Outcome::skipped(
            SkipReason::UncommittedChanges,
            format!("{} with uncommitted changes", plural(dirty, "file")),
        ));
    }
    let current = status
        .working_tree
        .branch
        .as_deref()
        .unwrap_or("HEAD")
        .to_string();
    let before = git.run_ok(&["rev-parse", "HEAD"]).await?;
    let merged = git.run(&["merge", "--no-edit", target]).await?;
    if !merged.success() {
        let git_dir = git.run_ok(&["rev-parse", "--absolute-git-dir"]).await?;
        if detect_operation(git_dir.trim().as_ref()) == Some(InProgressOperation::Merge) {
            if !allow_conflicts {
                git.run(&["merge", "--abort"]).await?;
                return Ok(Outcome::failed(format!(
                    "Merging {target} hit conflicts and was aborted; nothing changed"
                )));
            }
            return Ok(Outcome::failed(format!(
                "Merging {target} into {current} hit conflicts; resolve them or abort"
            )));
        }
        return Ok(Outcome::failed(failure_message(&merged)));
    }
    let after = git.run_ok(&["rev-parse", "HEAD"]).await?;
    if before.trim() == after.trim() {
        Ok(Outcome::succeeded(format!(
            "{current} is already up to date with {target}"
        )))
    } else {
        Ok(Outcome::succeeded(format!(
            "Merged {target} into {current}"
        )))
    }
}

async fn abort_operation(git: &mut Git) -> Result<Outcome, GitError> {
    let status = repo_status(git).await?;
    let Some(operation) = status.operation else {
        return Ok(Outcome::succeeded("No operation in progress"));
    };
    let args: &[&str] = match operation {
        InProgressOperation::Rebase => &["rebase", "--abort"],
        InProgressOperation::Merge => &["merge", "--abort"],
        InProgressOperation::CherryPick => &["cherry-pick", "--abort"],
        InProgressOperation::Revert => &["revert", "--abort"],
        InProgressOperation::Bisect => &["bisect", "reset"],
    };
    let aborted = git.run(args).await?;
    Ok(if aborted.success() {
        Outcome::succeeded(format!("Aborted {}", operation.describe()))
    } else {
        Outcome::failed(failure_message(&aborted))
    })
}

async fn continue_operation(git: &mut Git) -> Result<Outcome, GitError> {
    let status = repo_status(git).await?;
    let Some(operation) = status.operation else {
        return Ok(Outcome::succeeded("No operation in progress"));
    };
    if status.working_tree.conflicts > 0 {
        return Ok(Outcome::failed(format!(
            "Resolve and mark {} before continuing",
            plural(status.working_tree.conflicts, "conflicted file")
        )));
    }
    let args: &[&str] = match operation {
        InProgressOperation::Rebase => &["-c", "core.editor=:", "rebase", "--continue"],
        InProgressOperation::Merge => &["-c", "core.editor=:", "merge", "--continue"],
        InProgressOperation::CherryPick => &["-c", "core.editor=:", "cherry-pick", "--continue"],
        InProgressOperation::Revert => &["-c", "core.editor=:", "revert", "--continue"],
        InProgressOperation::Bisect => {
            return Ok(Outcome::failed("Use Abort to reset a bisect"));
        }
    };
    let continued = git.run(args).await?;
    Ok(if continued.success() {
        Outcome::succeeded(format!("Continued {}", operation.describe()))
    } else {
        Outcome::failed(failure_message(&continued))
    })
}

async fn skip_operation(git: &mut Git) -> Result<Outcome, GitError> {
    let status = repo_status(git).await?;
    let Some(operation) = status.operation else {
        return Ok(Outcome::succeeded("No operation in progress"));
    };
    let args: &[&str] = match operation {
        InProgressOperation::Rebase => &["rebase", "--skip"],
        InProgressOperation::CherryPick => &["cherry-pick", "--skip"],
        InProgressOperation::Revert => &["revert", "--skip"],
        _ => {
            return Ok(Outcome::failed(format!(
                "Cannot skip {}",
                operation.describe()
            )));
        }
    };
    let skipped = git.run(args).await?;
    Ok(if skipped.success() {
        Outcome::succeeded(format!("Skipped commit in {}", operation.describe()))
    } else {
        Outcome::failed(failure_message(&skipped))
    })
}

async fn stash(
    git: &mut Git,
    message: Option<&str>,
    include_untracked: bool,
) -> Result<Outcome, GitError> {
    let status = repo_status(git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(blocked);
    }
    let count = if include_untracked {
        status.working_tree.tracked_changes + status.working_tree.untracked
    } else {
        status.working_tree.tracked_changes
    };
    if count == 0 {
        return Ok(Outcome::succeeded("Nothing to stash"));
    }
    let label = message
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .unwrap_or(STASH_MESSAGE);
    let mut args = vec!["stash", "push"];
    if include_untracked {
        args.push("--include-untracked");
    }
    args.extend(["--message", label]);
    let stashed = git.run(&args).await?;
    Ok(if stashed.success() {
        Outcome::succeeded(format!("Stashed {}", plural(count, "changed file")))
    } else {
        Outcome::failed(failure_message(&stashed))
    })
}

async fn commit(
    git: &mut Git,
    message: &str,
    include_untracked: bool,
    staged_only: bool,
) -> Result<Outcome, GitError> {
    let message = message.trim();
    if message.is_empty() {
        return Ok(Outcome::failed("A commit message is required"));
    }
    let status = repo_status(git).await?;
    if let Some(blocked) = blocked_by_operation(&status) {
        return Ok(blocked);
    }
    let committed = if staged_only {
        let changes = list_changes(git).await?;
        if !changes.iter().any(|c| c.staged) {
            return Ok(Outcome::succeeded("Nothing staged to commit"));
        }
        git.run(&["commit", "--message", message]).await?
    } else if include_untracked {
        if status.working_tree.tracked_changes == 0 && status.working_tree.untracked == 0 {
            return Ok(Outcome::succeeded("Nothing to commit"));
        }
        let added = git.run(&["add", "--all"]).await?;
        if !added.success() {
            return Ok(Outcome::failed(failure_message(&added)));
        }
        git.run(&["commit", "--message", message]).await?
    } else {
        if status.working_tree.tracked_changes == 0 {
            return Ok(Outcome::succeeded("Nothing to commit"));
        }
        git.run(&["commit", "--all", "--message", message]).await?
    };
    if !committed.success() {
        return Ok(Outcome::failed(failure_message(&committed)));
    }
    let sha = git.run_ok(&["rev-parse", "--short", "HEAD"]).await?;
    Ok(Outcome::succeeded(format!("Committed {}", sha.trim())))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::test_support::Fixture;

    async fn act(fixture: &Fixture, action: Action) -> Outcome {
        run_action(Git::new(&fixture.work), &action).await.outcome
    }

    fn current_branch(fixture: &Fixture) -> String {
        fixture.git(&fixture.work, &["branch", "--show-current"])
    }

    #[tokio::test]
    async fn summarize_reports_branch_and_default() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "-c", "feature"]);
        fs::write(fixture.work.join("README.md"), "changed\n").unwrap();
        fs::write(fixture.work.join("new.txt"), "x").unwrap();

        let summary = summarize(&mut Git::new(&fixture.work)).await.unwrap();
        assert_eq!(summary.default_branch.as_deref(), Some("main"));
        assert_eq!(
            summary.status.working_tree.branch.as_deref(),
            Some("feature")
        );
        assert_eq!(summary.status.working_tree.tracked_changes, 1);
        assert_eq!(summary.status.working_tree.untracked, 1);
        assert_eq!(summary.status.operation, None);
    }

    #[tokio::test]
    async fn summarize_reports_when_the_repository_was_last_fetched() {
        let fixture = Fixture::new();
        let cloned = summarize(&mut Git::new(&fixture.work)).await.unwrap();
        assert!(
            cloned.status.last_fetch_unix.is_some(),
            "a fresh clone counts as fetched"
        );
        let local = fixture.root().join("local-only");
        fixture.git(
            fixture.root(),
            &["init", "--quiet", local.to_str().unwrap()],
        );
        let never = summarize(&mut Git::new(&local)).await.unwrap();
        assert_eq!(never.status.last_fetch_unix, None);
        assert!(!never.has_remotes);
        assert!(cloned.has_remotes);

        fixture.git(&fixture.work, &["fetch", "--quiet"]);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        let fetched = summarize(&mut Git::new(&fixture.work))
            .await
            .unwrap()
            .status
            .last_fetch_unix
            .unwrap();
        assert!((now - fetched).abs() < 60, "{now} vs {fetched}");
    }

    #[tokio::test]
    async fn default_branch_falls_back_to_ls_remote_when_origin_head_is_unset() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["remote", "set-head", "origin", "--delete"]);
        let summary = summarize(&mut Git::new(&fixture.work)).await.unwrap();
        assert_eq!(summary.default_branch.as_deref(), Some("main"));
    }

    #[tokio::test]
    async fn checkout_default_switches_from_clean_feature_branch() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "-c", "feature"]);
        assert_eq!(
            act(&fixture, Action::CheckoutDefault).await,
            Outcome::succeeded("Switched to main")
        );
        assert_eq!(current_branch(&fixture), "main");
    }

    #[tokio::test]
    async fn checkout_default_creates_tracking_branch_when_missing_locally() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "-c", "feature"]);
        fixture.git(&fixture.work, &["branch", "-D", "main"]);
        assert_eq!(
            act(&fixture, Action::CheckoutDefault).await,
            Outcome::succeeded("Switched to main")
        );
        assert_eq!(
            fixture.git(
                &fixture.work,
                &["rev-parse", "--abbrev-ref", "main@{upstream}"]
            ),
            "origin/main"
        );
    }

    #[tokio::test]
    async fn checkout_default_skips_when_tracked_files_are_dirty() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "-c", "feature"]);
        fs::write(fixture.work.join("README.md"), "dirty\n").unwrap();
        assert_eq!(
            act(&fixture, Action::CheckoutDefault).await,
            Outcome::skipped(
                SkipReason::UncommittedChanges,
                "1 file with uncommitted changes"
            )
        );
        assert_eq!(current_branch(&fixture), "feature");
    }

    #[tokio::test]
    async fn checkout_default_ignores_untracked_files() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "-c", "feature"]);
        fs::write(fixture.work.join("scratch.txt"), "x").unwrap();
        assert_eq!(
            act(&fixture, Action::CheckoutDefault).await,
            Outcome::succeeded("Switched to main")
        );
        assert!(fixture.work.join("scratch.txt").exists());
    }

    #[tokio::test]
    async fn checkout_default_is_a_no_op_on_default_branch() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("README.md"), "dirty\n").unwrap();
        assert_eq!(
            act(&fixture, Action::CheckoutDefault).await,
            Outcome::succeeded("Already on main")
        );
    }

    #[tokio::test]
    async fn actions_skip_during_merge_conflict() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "-c", "feature"]);
        fixture.commit(&fixture.work, "README.md", "feature\n", "feature change");
        fixture.git(&fixture.work, &["switch", "main"]);
        fixture.commit(&fixture.work, "README.md", "main\n", "main change");
        fixture.git(&fixture.work, &["switch", "feature"]);
        let merge = Git::new(&fixture.work)
            .run(&["merge", "main"])
            .await
            .unwrap();
        assert!(!merge.success());

        for action in [
            Action::CheckoutDefault,
            Action::Pull {
                strategy: PullStrategy::FastForwardOnly,
            },
            Action::Stash {
                message: None,
                include_untracked: false,
            },
        ] {
            assert!(matches!(
                act(&fixture, action).await,
                Outcome::Skipped {
                    reason: SkipReason::OperationInProgress,
                    ..
                }
            ),);
        }
    }

    #[tokio::test]
    async fn pull_fast_forwards_and_reports_commit_count() {
        let fixture = Fixture::new();
        fixture.commit(&fixture.seed, "a.txt", "a", "a");
        fixture.commit(&fixture.seed, "b.txt", "b", "b");
        fixture.git(&fixture.seed, &["push", "--quiet"]);

        let pull_ff = || Action::Pull {
            strategy: PullStrategy::FastForwardOnly,
        };
        assert_eq!(
            act(&fixture, pull_ff()).await,
            Outcome::succeeded("Fast-forwarded main by 2 commits")
        );
        assert_eq!(
            act(&fixture, pull_ff()).await,
            Outcome::succeeded("Already up to date")
        );
    }

    #[tokio::test]
    async fn pull_refuses_to_merge_diverged_history_even_when_configured_to_rebase() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["config", "pull.rebase", "true"]);
        fixture.commit(&fixture.seed, "upstream.txt", "u", "upstream");
        fixture.git(&fixture.seed, &["push", "--quiet"]);
        fixture.commit(&fixture.work, "local.txt", "l", "local");
        let before = fixture.git(&fixture.work, &["rev-parse", "HEAD"]);

        assert!(matches!(
            act(
                &fixture,
                Action::Pull {
                    strategy: PullStrategy::FastForwardOnly,
                }
            )
            .await,
            Outcome::Failed { message, .. } if message.contains("diverged")
        ));
        assert_eq!(fixture.git(&fixture.work, &["rev-parse", "HEAD"]), before);
    }

    #[tokio::test]
    async fn pull_skips_branch_without_upstream() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "-c", "local-only"]);
        assert_eq!(
            act(
                &fixture,
                Action::Pull {
                    strategy: PullStrategy::FastForwardOnly,
                }
            )
            .await,
            Outcome::skipped(SkipReason::NoUpstream, "local-only has no upstream branch")
        );
    }

    #[tokio::test]
    async fn pull_skips_detached_head() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "--detach"]);
        assert!(matches!(
            act(
                &fixture,
                Action::Pull {
                    strategy: PullStrategy::FastForwardOnly,
                }
            )
            .await,
            Outcome::Skipped {
                reason: SkipReason::DetachedHead,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn stash_keeps_untracked_files_in_place() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("README.md"), "dirty\n").unwrap();
        fs::write(fixture.work.join(".env"), "SECRET=1").unwrap();

        assert_eq!(
            act(
                &fixture,
                Action::Stash {
                    message: None,
                    include_untracked: false,
                }
            )
            .await,
            Outcome::succeeded("Stashed 1 changed file")
        );
        assert_eq!(
            fs::read_to_string(fixture.work.join("README.md")).unwrap(),
            "hello\n"
        );
        assert!(fixture.work.join(".env").exists());
        assert!(
            fixture
                .git(&fixture.work, &["stash", "list"])
                .contains(STASH_MESSAGE)
        );
        assert_eq!(
            act(
                &fixture,
                Action::Stash {
                    message: None,
                    include_untracked: false,
                }
            )
            .await,
            Outcome::succeeded("Nothing to stash")
        );
    }

    #[tokio::test]
    async fn stash_supports_custom_message_and_untracked_files() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("notes.txt"), "draft\n").unwrap();

        assert_eq!(
            act(
                &fixture,
                Action::Stash {
                    message: Some("save draft".into()),
                    include_untracked: true,
                }
            )
            .await,
            Outcome::succeeded("Stashed 1 changed file")
        );
        assert!(!fixture.work.join("notes.txt").exists());
        assert!(
            fixture
                .git(&fixture.work, &["stash", "list"])
                .contains("save draft")
        );
    }

    #[tokio::test]
    async fn commit_commits_tracked_changes_only() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("README.md"), "dirty\n").unwrap();
        fs::write(fixture.work.join(".env"), "SECRET=1").unwrap();

        let outcome = act(
            &fixture,
            Action::Commit {
                message: " WIP \n".into(),
                include_untracked: false,
                staged_only: false,
            },
        )
        .await;
        assert!(
            matches!(outcome, Outcome::Succeeded { ref message } if message.starts_with("Committed "))
        );
        assert_eq!(
            fixture.git(&fixture.work, &["log", "-1", "--format=%s"]),
            "WIP"
        );
        assert_eq!(
            fixture.git(&fixture.work, &["status", "--porcelain"]),
            "?? .env"
        );
    }

    #[tokio::test]
    async fn commit_can_include_untracked_files() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("new.txt"), "brand new\n").unwrap();

        let outcome = act(
            &fixture,
            Action::Commit {
                message: "add new file".into(),
                include_untracked: true,
                staged_only: false,
            },
        )
        .await;
        assert!(
            matches!(outcome, Outcome::Succeeded { ref message } if message.starts_with("Committed "))
        );
        assert_eq!(fixture.git(&fixture.work, &["status", "--porcelain"]), "");
    }

    #[tokio::test]
    async fn commit_staged_only_commits_only_staged_changes() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("README.md"), "dirty\n").unwrap();
        fs::write(fixture.work.join("staged.txt"), "staged\n").unwrap();
        fixture.git(&fixture.work, &["add", "staged.txt"]);

        let outcome = act(
            &fixture,
            Action::Commit {
                message: "staged only".into(),
                include_untracked: false,
                staged_only: true,
            },
        )
        .await;
        assert!(
            matches!(outcome, Outcome::Succeeded { ref message } if message.starts_with("Committed "))
        );
        assert_eq!(
            fixture.git(&fixture.work, &["status", "--porcelain"]),
            "M README.md"
        );
    }

    #[tokio::test]
    async fn push_branch_pushes_and_sets_upstream_for_new_branch() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "-c", "feature"]);
        fixture.commit(&fixture.work, "f.txt", "f", "feature commit");

        assert_eq!(
            act(
                &fixture,
                Action::PushBranch {
                    branch: None,
                    set_upstream: false,
                }
            )
            .await,
            Outcome::skipped(SkipReason::NoUpstream, "feature has no upstream branch")
        );

        assert_eq!(
            act(
                &fixture,
                Action::PushBranch {
                    branch: None,
                    set_upstream: true,
                }
            )
            .await,
            Outcome::succeeded("Pushed feature to origin and set upstream")
        );
        assert_eq!(
            fixture.git(
                &fixture.work,
                &["rev-parse", "--abbrev-ref", "feature@{upstream}"]
            ),
            "origin/feature"
        );
    }

    #[tokio::test]
    async fn creates_and_switches_branches() {
        let fixture = Fixture::new();
        assert_eq!(
            act(
                &fixture,
                Action::CreateBranch {
                    name: "topic".into(),
                    from: None,
                }
            )
            .await,
            Outcome::succeeded("Created and switched to topic")
        );
        assert_eq!(current_branch(&fixture), "topic");

        assert_eq!(
            act(
                &fixture,
                Action::SwitchBranch {
                    branch: "main".into(),
                }
            )
            .await,
            Outcome::succeeded("Switched to main")
        );
        assert_eq!(current_branch(&fixture), "main");
    }

    #[tokio::test]
    async fn rebases_and_merges_feature_branch_and_aborts_conflicts() {
        let fixture = Fixture::new();
        fixture.git(&fixture.work, &["switch", "-c", "feature"]);
        fixture.commit(&fixture.work, "feat.txt", "f\n", "feature commit");
        fixture.git(&fixture.work, &["switch", "main"]);
        fixture.commit(&fixture.work, "main.txt", "m\n", "main commit");
        fixture.git(&fixture.work, &["switch", "feature"]);

        assert_eq!(
            act(
                &fixture,
                Action::RebaseOnto {
                    target: "main".into(),
                    allow_conflicts: false,
                }
            )
            .await,
            Outcome::succeeded("Rebased feature onto main")
        );
        assert!(fixture.work.join("main.txt").exists());

        fixture.git(&fixture.work, &["switch", "main"]);
        fixture.commit(&fixture.work, "README.md", "main edit\n", "main edit");
        fixture.git(&fixture.work, &["switch", "feature"]);
        fixture.commit(&fixture.work, "README.md", "feature edit\n", "feature edit");

        assert!(matches!(
            act(
                &fixture,
                Action::MergeBranch {
                    target: "main".into(),
                    allow_conflicts: true,
                }
            )
            .await,
            Outcome::Failed { message, .. } if message.contains("hit conflicts")
        ));
        assert_eq!(
            summarize(&mut Git::new(&fixture.work))
                .await
                .unwrap()
                .status
                .operation,
            Some(InProgressOperation::Merge)
        );
        assert_eq!(
            act(&fixture, Action::AbortOperation).await,
            Outcome::succeeded("Aborted a merge")
        );
        assert_eq!(
            summarize(&mut Git::new(&fixture.work))
                .await
                .unwrap()
                .status
                .operation,
            None
        );
    }

    #[tokio::test]
    async fn pulls_diverged_branch_with_rebase_or_merge() {
        let fixture = Fixture::new();
        fixture.commit(&fixture.seed, "upstream.txt", "u\n", "upstream");
        fixture.git(&fixture.seed, &["push", "--quiet"]);
        fixture.commit(&fixture.work, "local.txt", "l\n", "local");

        assert_eq!(
            act(
                &fixture,
                Action::Pull {
                    strategy: PullStrategy::Rebase,
                }
            )
            .await,
            Outcome::succeeded("Rebased main onto upstream")
        );
        assert!(fixture.work.join("upstream.txt").exists());
        assert!(fixture.work.join("local.txt").exists());
    }

    #[tokio::test]
    async fn commit_requires_a_message() {
        let fixture = Fixture::new();
        fs::write(fixture.work.join("README.md"), "dirty\n").unwrap();
        assert_eq!(
            act(
                &fixture,
                Action::Commit {
                    message: "  ".into(),
                    include_untracked: false,
                    staged_only: false,
                }
            )
            .await,
            Outcome::failed("A commit message is required")
        );
    }

    #[tokio::test]
    async fn results_include_the_commands_that_ran() {
        let fixture = Fixture::new();
        let result = run_action(
            Git::new(&fixture.work),
            &Action::Pull {
                strategy: PullStrategy::FastForwardOnly,
            },
        )
        .await;
        assert!(
            result
                .commands
                .iter()
                .any(|c| c.args.first().map(String::as_str) == Some("pull"))
        );
    }

    #[test]
    fn classifies_common_network_failures() {
        let cases = [
            (
                "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
                Some(FailureReason::AuthenticationRequired),
            ),
            (
                "git@github.com: Permission denied (publickey).",
                Some(FailureReason::AuthenticationRequired),
            ),
            (
                "remote: Permission to me/repo.git denied to me.",
                Some(FailureReason::AuthenticationRequired),
            ),
            (
                "Host key verification failed.",
                Some(FailureReason::HostKeyUnverified),
            ),
            (
                "remote: Repository not found.",
                Some(FailureReason::RepositoryNotFound),
            ),
            (
                "ssh: Could not resolve hostname x: nodename nor servname provided",
                Some(FailureReason::NetworkUnreachable),
            ),
            (
                "fatal: unable to access 'https://x/': Could not resolve host: x",
                Some(FailureReason::NetworkUnreachable),
            ),
            (
                "git fetch timed out after 120s",
                Some(FailureReason::TimedOut),
            ),
            ("Not possible to fast-forward", None),
        ];
        for (message, expected) in cases {
            assert_eq!(classify_failure(message), expected, "{message}");
        }
        assert!(matches!(
            Outcome::failed("Authentication failed for 'https://x'"),
            Outcome::Failed {
                reason: Some(FailureReason::AuthenticationRequired),
                ..
            }
        ));
    }

    #[test]
    fn deserializes_actions_from_frontend_shape() {
        let action: Action = serde_json::from_str(r#"{"type":"commit","message":"m"}"#).unwrap();
        assert_eq!(
            action,
            Action::Commit {
                message: "m".into(),
                include_untracked: false,
                staged_only: false,
            }
        );
        let action: Action = serde_json::from_str(r#"{"type":"checkoutDefault"}"#).unwrap();
        assert_eq!(action, Action::CheckoutDefault);
        let action: Action = serde_json::from_str(
            r#"{"type":"push","plan":{"remote":"origin","branch":"main","commits":2,"force":true,"expectedRemoteSha":"abc"}}"#,
        )
        .unwrap();
        assert_eq!(
            action,
            Action::Push {
                plan: PushPlan {
                    remote: "origin".into(),
                    branch: "main".into(),
                    commits: 2,
                    force: true,
                    expected_remote_sha: Some("abc".into()),
                }
            }
        );
    }
}
