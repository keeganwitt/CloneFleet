import { invoke } from "@tauri-apps/api/core";
import { confirm, open, save } from "@tauri-apps/plugin-dialog";
import type {
  Action,
  AppSettings,
  GitInfo,
  OpenTarget,
  SettingsView,
  ActionResult,
  ArtifactReport,
  ArtifactTier,
  BranchDiff,
  BranchReport,
  BranchSettings,
  CleanupResult,
  CloneActivity,
  CloneReview,
  ConflictFile,
  FileChange,
  FileDiff,
  RebaseCommit,
  RebasePlanEntry,
  RemoteCheck,
  RemoteInfo,
  RepoHealth,
  RepoSummary,
  StashEntry,
  SubmoduleInfo,
  UndoAction,
  UnpushedReport,
  WorkspaceView,
} from "./types";

export const api = {
  getSettings: () => invoke<SettingsView>("get_settings"),
  setSettings: (settings: AppSettings) => invoke<SettingsView>("set_settings", { settings }),
  checkGit: (path: string) => invoke<GitInfo>("check_git", { path }),
  pickFile: async (): Promise<string | null> => {
    const picked = await open({ directory: false, multiple: false });
    return typeof picked === "string" ? picked : null;
  },
  loadWorkspace: () => invoke<WorkspaceView>("load_workspace"),
  openDirectories: (paths: string[]) => invoke<WorkspaceView>("open_directories", { paths }),
  openRecent: (roots: string[]) => invoke<WorkspaceView>("open_recent", { roots }),
  clearRecent: () => invoke<WorkspaceView>("clear_recent"),
  addDirectories: (paths: string[]) => invoke<WorkspaceView>("add_directories", { paths }),
  removeDirectory: (path: string) => invoke<WorkspaceView>("remove_directory", { path }),
  closeAllDirectories: () => invoke<WorkspaceView>("close_all_directories"),
  rescanWorkspace: () => invoke<WorkspaceView>("rescan_workspace"),
  removeRepos: (paths: string[]) => invoke<WorkspaceView>("remove_repos", { paths }),
  restoreExcluded: () => invoke<WorkspaceView>("restore_excluded"),
  repoSummary: (path: string) => invoke<RepoSummary>("repo_summary", { path }),
  runAction: (path: string, action: Action, runId?: number) =>
    invoke<ActionResult>("run_action", { path, action, runId: runId ?? null }),
  undoAction: (path: string, undo: UndoAction) =>
    invoke<ActionResult>("undo_action", { path, undo }),
  cancelRun: (runId: number) => invoke<void>("cancel_run", { runId }),
  listChanges: (path: string) => invoke<FileChange[]>("list_changes", { path }),
  stageFiles: (path: string, files: string[]) =>
    invoke<ActionResult>("stage_files", { path, files }),
  unstageFiles: (path: string, files: string[]) =>
    invoke<ActionResult>("unstage_files", { path, files }),
  stageAll: (path: string, includeUntracked: boolean) =>
    invoke<ActionResult>("stage_all", { path, includeUntracked }),
  discardChanges: (path: string, files: string[]) =>
    invoke<ActionResult>("discard_changes", { path, files }),
  pushBranches: (path: string, branches: string[]) =>
    invoke<CleanupResult>("push_branches", { path, branches }),
  analyzeBranches: (path: string, fetch: boolean) =>
    invoke<BranchReport>("analyze_branches", { path, fetch }),
  deleteBranches: (path: string, branches: string[], allowUnmerged: boolean) =>
    invoke<CleanupResult>("delete_branches", { path, branches, allowUnmerged }),
  removeWorktrees: (
    path: string,
    worktrees: string[],
    deleteBranches: boolean,
    allowUnmerged: boolean,
  ) =>
    invoke<CleanupResult>("remove_worktrees", { path, worktrees, deleteBranches, allowUnmerged }),
  scanArtifacts: (path: string) => invoke<ArtifactReport>("scan_artifacts", { path }),
  deleteArtifacts: (
    path: string,
    artifacts: string[],
    tiers: ArtifactTier[],
    removal: "delete" | "trash",
  ) => invoke<CleanupResult>("delete_artifacts", { path, artifacts, tiers, removal }),
  analyzeUnpushed: (path: string, fetch: boolean) =>
    invoke<UnpushedReport>("analyze_unpushed", { path, fetch }),
  dropStashes: (path: string, stashes: string[]) =>
    invoke<CleanupResult>("drop_stashes", { path, stashes }),
  listStashes: (path: string) => invoke<StashEntry[]>("list_stashes", { path }),
  stashDiff: (path: string, sha: string) => invoke<FileDiff[]>("stash_diff", { path, sha }),
  stashApply: (path: string, sha: string, pop: boolean) =>
    invoke<ActionResult>("stash_apply", { path, sha, pop }),
  stashBranch: (path: string, sha: string, branch: string) =>
    invoke<ActionResult>("stash_branch", { path, sha, branch }),
  listBranchNames: (path: string) => invoke<string[]>("list_branch_names", { path }),
  getBranchSettings: (path: string) => invoke<BranchSettings>("get_branch_settings", { path }),
  setBranchSettings: (path: string, settings: BranchSettings) =>
    invoke<void>("set_branch_settings", { path, settings }),
  listRemotes: (path: string) => invoke<RemoteInfo[]>("list_remotes", { path }),
  checkRemotes: (path: string) => invoke<RemoteCheck[]>("check_remotes", { path }),
  repoHealth: (path: string, staleDays: number) =>
    invoke<RepoHealth>("repo_health", { path, staleDays }),
  cloneActivity: (path: string) => invoke<CloneActivity>("clone_activity", { path }),
  reviewClone: (path: string) => invoke<CloneReview>("review_clone", { path }),
  trashClone: (path: string, reviewed: CloneReview) =>
    invoke<CleanupResult>("trash_clone", { path, reviewed }),
  branchDiff: (path: string, branch: string, base?: string) =>
    invoke<BranchDiff>("branch_diff", { path, branch, base: base ?? null }),
  workingFileDiff: (path: string, file: string, untracked: boolean) =>
    invoke<FileDiff>("working_file_diff", { path, file, untracked }),
  readConflict: (path: string, file: string) =>
    invoke<ConflictFile>("read_conflict", { path, file }),
  resolveConflict: (path: string, file: string, content: string, markResolved: boolean) =>
    invoke<ActionResult>("resolve_conflict", { path, file, content, markResolved }),
  resolveConflictSide: (path: string, file: string, side: "ours" | "theirs") =>
    invoke<ActionResult>("resolve_conflict_side", { path, file, side }),
  listRebaseCommits: (path: string, onto: string) =>
    invoke<RebaseCommit[]>("list_rebase_commits", { path, onto }),
  runInteractiveRebase: (path: string, onto: string, entries: RebasePlanEntry[]) =>
    invoke<ActionResult>("run_interactive_rebase", { path, onto, entries }),
  listSubmodules: (path: string) => invoke<SubmoduleInfo[]>("list_submodules", { path }),
  saveTextFile: async (defaultName: string, contents: string): Promise<boolean> => {
    const path = await save({ defaultPath: defaultName });
    if (!path) return false;
    await invoke<void>("save_text_file", { path, contents });
    return true;
  },
  openRepo: (path: string, target: OpenTarget) => invoke<void>("open_repo", { path, target }),
  openWeb: (url: string) => invoke<void>("open_web", { url }),
  pickApp: async (): Promise<string | null> => {
    const picked = await open({ directory: false, multiple: false });
    return typeof picked === "string" ? picked : null;
  },
  confirmDestructive: (message: string, okLabel: string) =>
    confirm(message, { title: "Confirm", kind: "warning", okLabel, cancelLabel: "Cancel" }),
  pickDirectories: async (): Promise<string[]> => {
    const picked = await open({ directory: true, multiple: true });
    if (picked === null) return [];
    return Array.isArray(picked) ? picked : [picked];
  },
};
