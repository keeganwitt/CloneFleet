export type InProgressOperation = "rebase" | "merge" | "cherryPick" | "revert" | "bisect";

export interface RepoSummary {
  branch: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  trackedChanges: number;
  untracked: number;
  conflicts: number;
  operation: InProgressOperation | null;
  lastFetchUnix: number | null;
  defaultBranch: string | null;
  mainBranches: string[];
  defaultOverridden: boolean;
  hasRemotes: boolean;
}

export type PullStrategy = "fastForwardOnly" | "rebase" | "merge";

export type Action =
  | { type: "checkoutDefault" }
  | { type: "pull"; strategy?: PullStrategy }
  | { type: "switchBranch"; branch: string }
  | { type: "createBranch"; name: string; from?: string | null }
  | { type: "rebaseOnto"; target: string; allowConflicts?: boolean }
  | { type: "mergeBranch"; target: string; allowConflicts?: boolean }
  | { type: "abortOperation" }
  | { type: "continueOperation" }
  | { type: "skipOperation" }
  | { type: "updateSubmodules" }
  | { type: "runGc"; aggressive?: boolean }
  | { type: "lfsPull" }
  | { type: "lfsPrune" }
  | { type: "stash"; message?: string | null; includeUntracked?: boolean }
  | { type: "commit"; message: string; includeUntracked?: boolean; stagedOnly?: boolean }
  | { type: "rebaseFork" }
  | { type: "push"; plan: PushPlan }
  | { type: "pushBranch"; branch?: string | null; setUpstream?: boolean }
  | { type: "fetch" }
  | { type: "syncDefaultBranch" }
  | { type: "renameBranch"; remote: string; from: string; to: string }
  | { type: "setRemoteUrl"; remote: string; url: string };

export interface PushPlan {
  remote: string;
  branch: string;
  commits: number;
  force: boolean;
  expectedRemoteSha: string | null;
}

export type SkipReason =
  | "uncommittedChanges"
  | "operationInProgress"
  | "detachedHead"
  | "noUpstream"
  | "noDefaultBranch"
  | "protected"
  | "notMerged"
  | "worktreeDirty"
  | "worktreeLocked"
  | "notFound"
  | "noUpstreamRemote"
  | "notOnDefaultBranch"
  | "noRemote"
  | "alreadyExists"
  | "cancelled"
  | "notIgnored"
  | "notArtifact"
  | "containsRepository"
  | "tierHidden"
  | "changedSinceReview"
  | "notRepositoryRoot";

export type Outcome =
  | { status: "succeeded"; message: string }
  | { status: "skipped"; reason: SkipReason; message: string }
  | { status: "failed"; message: string; reason?: FailureReason | null };

export type FailureReason =
  | "authenticationRequired"
  | "hostKeyUnverified"
  | "repositoryNotFound"
  | "networkUnreachable"
  | "timedOut";

export interface CommandRecord {
  kind?: "git" | "filesystem";
  args: string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type UndoAction =
  | { type: "restoreBranches"; branches: { name: string; sha: string }[] }
  | { type: "restoreStashes"; stashes: { sha: string; message: string }[] }
  | { type: "restoreRemoteUrl"; remote: string; previousUrl: string; expectedUrl: string }
  | { type: "switchBranchBack"; previousBranch: string; expectedBranch: string }
  | { type: "renameBranchBack"; remote: string; from: string; to: string };

export interface ActionResult {
  outcome: Outcome;
  followUp: Action | null;
  undo?: UndoAction | null;
  commands: CommandRecord[];
}

export type MergeEvidence = "ancestor" | "patchEquivalent" | "squashed";

export interface Merged {
  evidence: MergeEvidence;
  base: string;
}

export type Protection = "default" | "current" | "checkedOutInWorktree";

export interface BranchInfo {
  name: string;
  sha: string;
  upstream: string | null;
  upstreamGone: boolean;
  lastCommitUnix: number;
  author: string;
  subject: string;
  uniqueCommits: number | null;
  containedInRemote: string | null;
  merged: Merged | null;
  protection: Protection | null;
  worktree: string | null;
}

export interface WorktreeInfo {
  path: string;
  head: string | null;
  branch: string | null;
  isMain: boolean;
  locked: boolean;
  prunable: boolean;
  dirty: boolean | null;
  merged: Merged | null;
  lastCommitUnix: number | null;
}

export interface BranchReport {
  defaultBranch: string | null;
  bases: string[];
  branches: BranchInfo[];
  worktrees: WorktreeInfo[];
  warnings: string[];
}

export type ItemOutcome = Outcome & { item: string };

export interface CleanupResult {
  items: ItemOutcome[];
  undo?: UndoAction | null;
  commands: CommandRecord[];
}

export type ChangeKind =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "copied"
  | "typeChanged"
  | "conflicted"
  | "untracked";

export interface FileChange {
  path: string;
  originalPath: string | null;
  kind: ChangeKind;
  staged: boolean;
  unstaged: boolean;
}

export interface UnpushedBranch {
  name: string;
  upstream: string | null;
  upstreamGone: boolean;
  commits: number;
  lastCommitUnix: number;
  merged: Merged | null;
}

export interface StashEntry {
  index: number;
  sha: string;
  createdUnix: number;
  message: string;
}

export interface UnpushedReport {
  hasRemotes: boolean;
  branches: UnpushedBranch[];
  stashes: StashEntry[];
  dirtyWorktrees: string[];
  warnings: string[];
}

export interface RootView {
  path: string;
  repoCount: number;
  missing: boolean;
}

export interface WorkspaceView {
  roots: RootView[];
  repos: string[];
  excludedCount: number;
  recent: string[][];
}

export interface BranchSettings {
  primary: string | null;
  additional: string[];
}

export interface CommitInfo {
  sha: string;
  author: string;
  dateUnix: number;
  subject: string;
  body: string;
}

export interface FileDiff {
  path: string;
  oldPath: string | null;
  additions: number | null;
  deletions: number | null;
  patch: string;
  truncated: boolean;
}

export interface BranchDiff {
  branch: string;
  base: string;
  commits: CommitInfo[];
  commitsTruncated: boolean;
  files: FileDiff[];
}

export type ConflictSegment =
  | { kind: "context"; text: string }
  | {
      kind: "conflict";
      id: number;
      oursLabel: string;
      theirsLabel: string;
      ours: string;
      base: string | null;
      theirs: string;
    };

export interface ConflictFile {
  path: string;
  raw: string;
  segments: ConflictSegment[];
  conflictCount: number;
}

export interface RebaseCommit {
  sha: string;
  shortSha: string;
  author: string;
  dateUnix: number;
  subject: string;
  body: string;
}

export type RebaseAction = "pick" | "reword" | "squash" | "fixup" | "drop";

export interface RebasePlanEntry {
  action: RebaseAction;
  sha: string;
  message?: string | null;
}

export type SubmoduleState = "clean" | "uninitialized" | "outOfSync" | "conflict";

export interface SubmoduleInfo {
  path: string;
  sha: string;
  state: SubmoduleState;
  describe: string | null;
}

export type Theme = "system" | "light" | "dark";

export interface AppSettings {
  gitPath: string | null;
  theme: Theme;
  reopenLast: boolean;
  rememberRecent: boolean;
  terminal: LaunchTarget | null;
  editor: LaunchTarget | null;
  webHosts: WebHost[];
  extraIdentities: string[];
}

export interface CloneRisks {
  hasRemotes: boolean;
  unpushedBranches: string[];
  unpushedDetachedHeads: { worktree: string; sha: string; commits: number }[];
  stashes: number;
  dirtyWorktrees: string[];
  linkedWorktreesOutside: string[];
  nestedRepos: string[];
  ignoredFiles: string[];
  ignoredFileCount: number;
}

export interface CloneReview {
  risks: CloneRisks;
  snapshot: string;
}

export interface CloneActivity {
  identities: string[];
  lastCommitByMeUnix: number | null;
  lastLocalActivityUnix: number | null;
  risks: CloneRisks;
  snapshot: string;
  warnings: string[];
}

export interface LaunchTarget {
  app: string;
  args: string;
}

export interface WebHost {
  host: string;
  webUrl: string;
}

export type OpenTarget = "fileManager" | "terminal" | "editor";

export interface GitInfo {
  path: string | null;
  version: string | null;
  error: string | null;
}

export interface SettingsView {
  settings: AppSettings;
  detectedGit: string | null;
  activeGit: GitInfo;
}

export interface RepoHealth {
  mergedBranches: number;
  remoteDeletedBranches: number;
  staleBranches: number;
  removableWorktrees: number;
  staleWorktrees: number;
  unpushedBranches: number;
  stashes: number;
  warnings: string[];
}

export interface RemoteInfo {
  name: string;
  fetchUrl: string;
  pushUrl: string | null;
}

export type RemoteStatus =
  "ok" | "redirected" | "notFound" | "authenticationRequired" | "unreachable" | "error";

export interface RemoteCheck {
  name: string;
  status: RemoteStatus;
  redirectUrl: string | null;
  message: string | null;
}

export type ArtifactTier = "buildOutput" | "reinstall" | "unreproducible";

export interface Artifact {
  path: string;
  worktree: string;
  kind: string;
  tier: ArtifactTier;
  bytes: number;
  sharedBytes: number;
  files: number;
  modifiedUnix: number | null;
}

export interface ArtifactReport {
  artifacts: Artifact[];
  warnings: string[];
}
