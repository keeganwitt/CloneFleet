import type { BranchInfo, MergeEvidence, WorktreeInfo } from "./types";

export type BranchCategory = "merged" | "remoteDeleted" | "stale" | "active" | "protected";

export const BRANCH_CATEGORIES: { value: BranchCategory; label: string }[] = [
  { value: "merged", label: "Merged" },
  { value: "remoteDeleted", label: "Remote deleted" },
  { value: "stale", label: "Stale" },
  { value: "active", label: "Active" },
  { value: "protected", label: "Protected" },
];

export type CleanupSortKey = "item" | "repo" | "reason" | "lastCommit";

export interface CleanupSort {
  key: CleanupSortKey;
  direction: "ascending" | "descending";
}

export interface CleanupSortFields {
  repo: string;
  repoLabel: string;
  name: string;
  fullName: string;
  category: BranchCategory;
  statusLabel: string;
  reason: string;
  lastCommitUnix: number | null;
}

const CATEGORY_RANK: Record<BranchCategory, number> = {
  merged: 0,
  remoteDeleted: 1,
  stale: 2,
  active: 3,
  protected: 4,
};

export function compareCleanupItems(
  a: CleanupSortFields,
  b: CleanupSortFields,
  sort: CleanupSort,
): number {
  const byName = a.name.localeCompare(b.name) || a.fullName.localeCompare(b.fullName);
  const byRepo = a.repoLabel.localeCompare(b.repoLabel) || a.repo.localeCompare(b.repo);
  const tieBreaker = byName || byRepo;
  const sign = sort.direction === "ascending" ? 1 : -1;

  switch (sort.key) {
    case "item":
      return byName * sign || byRepo;
    case "repo":
      return byRepo * sign || byName;
    case "reason": {
      const byReason =
        CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category] ||
        a.statusLabel.localeCompare(b.statusLabel) ||
        a.reason.localeCompare(b.reason);
      return byReason * sign || tieBreaker;
    }
    case "lastCommit": {
      if (a.lastCommitUnix === b.lastCommitUnix) return tieBreaker;
      if (a.lastCommitUnix === null) return 1;
      if (b.lastCommitUnix === null) return -1;
      return (a.lastCommitUnix - b.lastCommitUnix) * sign || tieBreaker;
    }
  }
}

export function nextCleanupSort(current: CleanupSort, key: CleanupSortKey): CleanupSort {
  if (current.key !== key) return { key, direction: "ascending" };
  return { key, direction: current.direction === "ascending" ? "descending" : "ascending" };
}

const DAY_SECONDS = 24 * 60 * 60;

export function categorizeBranch(
  branch: BranchInfo,
  nowUnix: number,
  staleDays: number,
): BranchCategory {
  if (branch.protection) return "protected";
  if (branch.merged) return "merged";
  if (branch.upstreamGone) return "remoteDeleted";
  if (nowUnix - branch.lastCommitUnix >= staleDays * DAY_SECONDS) return "stale";
  return "active";
}

const EVIDENCE_LABELS: Record<MergeEvidence, string> = {
  ancestor: "merged into",
  patchEquivalent: "rebased onto",
  squashed: "squash-merged into",
};

export function describeBranch(branch: BranchInfo, category: BranchCategory): string {
  switch (category) {
    case "protected":
      switch (branch.protection) {
        case "default":
          return "Default branch";
        case "current":
          return "Checked out";
        default:
          return `Checked out in ${branch.worktree ?? "another worktree"}`;
      }
    case "merged":
      return `${capitalize(EVIDENCE_LABELS[branch.merged!.evidence])} ${branch.merged!.base}`;
    case "remoteDeleted":
      if (branch.containedInRemote) {
        return `${branch.upstream} was deleted; all commits are on ${branch.containedInRemote}`;
      }
      if (branch.uniqueCommits === 0) {
        return `${branch.upstream} was deleted; all commits are on another remote branch`;
      }
      return `${branch.upstream} was deleted; ${commits(branch.uniqueCommits)} not on any remote branch`;
    case "stale":
    case "active":
      if (branch.containedInRemote) {
        return `All commits are on ${branch.containedInRemote}`;
      }
      if (branch.uniqueCommits === 0) {
        return "All commits are on a remote branch";
      }
      return `${commits(branch.uniqueCommits)} not on any remote branch`;
  }
}

function commits(count: number | null): string {
  if (count === null) return "unknown commits";
  return count === 1 ? "1 commit" : `${count} commits`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function formatRecent(nowUnix: number, thenUnix: number): string {
  const seconds = Math.max(0, nowUnix - thenUnix);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return formatAge(nowUnix, thenUnix);
}

export function formatAge(nowUnix: number, thenUnix: number): string {
  const days = Math.floor((nowUnix - thenUnix) / DAY_SECONDS);
  if (days < 1) return "today";
  if (days < 60) return `${days}d ago`;
  if (days < 730) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

export interface WorktreeState {
  category: BranchCategory;
  selectable: boolean;

  label: string;
}

export function worktreeState(
  worktree: WorktreeInfo,
  nowUnix: number,
  staleDays: number,
): WorktreeState {
  const blocked = (label: string): WorktreeState => ({
    category: "protected",
    selectable: false,

    label,
  });
  if (worktree.isMain) return blocked("Main worktree");
  if (worktree.locked) return blocked("Locked");
  if (worktree.prunable) {
    return {
      category: "merged",
      selectable: true,

      label: "Directory missing; removing it clears git's record of it",
    };
  }
  if (worktree.dirty) return blocked("Has uncommitted or untracked files");
  if (worktree.merged) {
    return {
      category: "merged",
      selectable: true,

      label: `${capitalize(EVIDENCE_LABELS[worktree.merged.evidence])} ${worktree.merged.base}`,
    };
  }
  if (!worktree.branch) return blocked("Detached with commits only this worktree holds");
  const stale =
    worktree.lastCommitUnix !== null &&
    nowUnix - worktree.lastCommitUnix >= staleDays * DAY_SECONDS;
  return {
    category: stale ? "stale" : "active",
    selectable: true,

    label: `Not merged; removing it keeps ${worktree.branch}`,
  };
}
