import { basename, isWithin } from "./format";
import type { RepoState } from "./state";
import type { RepoSummary } from "./types";

export type BranchFilter = "all" | "onDefault" | "notOnDefault" | "detached";
export type ChangesFilter =
  "all" | "clean" | "dirty" | "modified" | "untracked" | "conflicts" | "inProgress";
export type SyncFilter = "all" | "upToDate" | "ahead" | "behind" | "diverged" | "noUpstream";

export interface Filters {
  directory: string;
  search: string;
  branch: BranchFilter;
  changes: ChangesFilter;
  sync: SyncFilter;
}

export const defaultFilters: Filters = {
  directory: "",
  search: "",
  branch: "all",
  changes: "all",
  sync: "all",
};

export const BRANCH_OPTIONS: { value: BranchFilter; label: string }[] = [
  { value: "all", label: "Any branch" },
  { value: "onDefault", label: "On default branch" },
  { value: "notOnDefault", label: "Not on default branch" },
  { value: "detached", label: "Detached HEAD" },
];

export const CHANGES_OPTIONS: { value: ChangesFilter; label: string }[] = [
  { value: "all", label: "Any changes" },
  { value: "clean", label: "Clean" },
  { value: "dirty", label: "Working tree changes" },
  { value: "modified", label: "Uncommitted changes" },
  { value: "untracked", label: "Untracked files" },
  { value: "conflicts", label: "Conflicts" },
  { value: "inProgress", label: "Operation in progress" },
];

export const SYNC_OPTIONS: { value: SyncFilter; label: string }[] = [
  { value: "all", label: "Any sync state" },
  { value: "upToDate", label: "Up to date" },
  { value: "ahead", label: "Ahead" },
  { value: "behind", label: "Behind" },
  { value: "diverged", label: "Diverged" },
  { value: "noUpstream", label: "No upstream" },
];

function matchesBranch(summary: RepoSummary, filter: BranchFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "onDefault":
      return Boolean(summary.defaultBranch && summary.branch === summary.defaultBranch);
    case "notOnDefault":
      return Boolean(summary.defaultBranch && summary.branch !== summary.defaultBranch);
    case "detached":
      return summary.branch === null;
  }
}

function matchesChanges(summary: RepoSummary, filter: ChangesFilter): boolean {
  const modified = summary.trackedChanges > 0 || summary.conflicts > 0;
  switch (filter) {
    case "all":
      return true;
    case "clean":
      return !modified && summary.untracked === 0 && summary.operation === null;
    case "dirty":
      return summary.trackedChanges > 0 || summary.untracked > 0;
    case "modified":
      return modified;
    case "untracked":
      return summary.untracked > 0;
    case "conflicts":
      return summary.conflicts > 0;
    case "inProgress":
      return summary.operation !== null;
  }
}

function matchesSync(summary: RepoSummary, filter: SyncFilter): boolean {
  const tracked = summary.branch !== null && summary.upstream !== null;
  const ahead = (summary.ahead ?? 0) > 0;
  const behind = (summary.behind ?? 0) > 0;
  switch (filter) {
    case "all":
      return true;
    case "upToDate":
      return tracked && !ahead && !behind;
    case "ahead":
      return tracked && ahead;
    case "behind":
      return tracked && behind;
    case "diverged":
      return tracked && ahead && behind;
    case "noUpstream":
      return !tracked;
  }
}

function matchesSearch(repo: RepoState, search: string): boolean {
  const terms = search.toLowerCase().replaceAll("\\", "/").split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = [
    basename(repo.path),
    repo.path.replaceAll("\\", "/"),
    repo.summary?.branch ?? "",
  ]
    .join("\n")
    .toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function isFiltering(filters: Filters): boolean {
  return (
    filters.directory !== "" ||
    filters.search.trim() !== "" ||
    filters.branch !== "all" ||
    filters.changes !== "all" ||
    filters.sync !== "all"
  );
}

export function matchesFilters(repo: RepoState, filters: Filters): boolean {
  if (filters.directory && !isWithin(repo.path, filters.directory)) return false;
  if (!matchesSearch(repo, filters.search)) return false;
  if (filters.branch === "all" && filters.changes === "all" && filters.sync === "all") return true;
  const summary = repo.summary;
  if (!summary) return false;
  return (
    matchesBranch(summary, filters.branch) &&
    matchesChanges(summary, filters.changes) &&
    matchesSync(summary, filters.sync)
  );
}
