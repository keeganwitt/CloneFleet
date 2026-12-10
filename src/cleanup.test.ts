import { describe, expect, it } from "vitest";
import {
  categorizeBranch,
  compareCleanupItems,
  describeBranch,
  formatAge,
  nextCleanupSort,
  worktreeState,
  type CleanupSort,
  type CleanupSortFields,
} from "./cleanup";
import type { BranchInfo, WorktreeInfo } from "./types";

const DAY = 86_400;
const NOW = 1_800_000_000;

const branch = (overrides: Partial<BranchInfo>): BranchInfo => ({
  name: "feature",
  sha: "abc",
  upstream: "origin/feature",
  upstreamGone: false,
  lastCommitUnix: NOW - DAY,
  author: "Ann",
  subject: "Work",
  uniqueCommits: 2,
  containedInRemote: null,
  merged: null,
  protection: null,
  worktree: null,
  ...overrides,
});

const worktree = (overrides: Partial<WorktreeInfo>): WorktreeInfo => ({
  path: "/wt",
  head: "abc",
  branch: "feature",
  isMain: false,
  locked: false,
  prunable: false,
  dirty: false,
  merged: { evidence: "ancestor", base: "origin/main" },
  lastCommitUnix: NOW - DAY,
  ...overrides,
});

describe("categorizeBranch", () => {
  it("prioritizes protection, then merge evidence, then deleted remote, then age", () => {
    const merged = { evidence: "squashed", base: "origin/main" } as const;
    const old = NOW - 100 * DAY;
    expect(categorizeBranch(branch({ protection: "default", merged }), NOW, 90)).toBe("protected");
    expect(categorizeBranch(branch({ merged, upstreamGone: true }), NOW, 90)).toBe("merged");
    expect(categorizeBranch(branch({ upstreamGone: true, lastCommitUnix: old }), NOW, 90)).toBe(
      "remoteDeleted",
    );
    expect(categorizeBranch(branch({ lastCommitUnix: old }), NOW, 90)).toBe("stale");
    expect(categorizeBranch(branch({ lastCommitUnix: old }), NOW, 120)).toBe("active");
    expect(categorizeBranch(branch({}), NOW, 90)).toBe("active");
  });
});

describe("describeBranch", () => {
  it("explains why a branch is in its category", () => {
    expect(
      describeBranch(branch({ merged: { evidence: "squashed", base: "upstream/main" } }), "merged"),
    ).toBe("Squash-merged into upstream/main");
    expect(
      describeBranch(branch({ merged: { evidence: "patchEquivalent", base: "main" } }), "merged"),
    ).toBe("Rebased onto main");
    expect(describeBranch(branch({ upstreamGone: true }), "remoteDeleted")).toBe(
      "origin/feature was deleted; 2 commits not on any remote branch",
    );
    expect(
      describeBranch(
        branch({ upstreamGone: true, uniqueCommits: 0, containedInRemote: "origin/release-2.x" }),
        "remoteDeleted",
      ),
    ).toBe("origin/feature was deleted; all commits are on origin/release-2.x");
    expect(describeBranch(branch({ uniqueCommits: 1 }), "stale")).toBe(
      "1 commit not on any remote branch",
    );
    expect(
      describeBranch(branch({ uniqueCommits: 0, containedInRemote: "origin/feature" }), "stale"),
    ).toBe("All commits are on origin/feature");
    expect(
      describeBranch(branch({ protection: "checkedOutInWorktree", worktree: "/wt" }), "protected"),
    ).toBe("Checked out in /wt");
  });
});

describe("formatAge", () => {
  it("uses coarse units", () => {
    expect(formatAge(NOW, NOW - 3600)).toBe("today");
    expect(formatAge(NOW, NOW - 5 * DAY)).toBe("5d ago");
    expect(formatAge(NOW, NOW - 120 * DAY)).toBe("4mo ago");
    expect(formatAge(NOW, NOW - 800 * DAY)).toBe("2y ago");
  });
});

describe("worktreeState", () => {
  const state = (overrides: Partial<WorktreeInfo>) => worktreeState(worktree(overrides), NOW, 90);

  it("identifies merged and missing worktrees", () => {
    expect(state({})).toMatchObject({ category: "merged", selectable: true });
    expect(state({ prunable: true, merged: null, dirty: null })).toMatchObject({
      category: "merged",
      label: "Directory missing; removing it clears git's record of it",
    });
  });

  it("offers unmerged worktrees as stale or active candidates that keep their branch", () => {
    expect(state({ merged: null, lastCommitUnix: NOW - 200 * DAY })).toEqual({
      category: "stale",
      selectable: true,
      label: "Not merged; removing it keeps feature",
    });
    expect(state({ merged: null })).toMatchObject({ category: "active", selectable: true });
  });

  it("never offers the main, locked, dirty, or detached unmerged worktrees", () => {
    for (const overrides of [
      { isMain: true },
      { locked: true },
      { dirty: true },
      { merged: null, branch: null },
    ]) {
      expect(state(overrides)).toMatchObject({ category: "protected", selectable: false });
    }
    expect(state({ dirty: true }).label).toBe("Has uncommitted or untracked files");
  });
});

describe("compareCleanupItems and nextCleanupSort", () => {
  const item = (overrides: Partial<CleanupSortFields>): CleanupSortFields => ({
    repo: "/ws/alpha",
    repoLabel: "alpha",
    name: "feat",
    fullName: "feat",
    category: "merged",
    statusLabel: "Merged",
    reason: "Merged into main",
    lastCommitUnix: NOW - DAY,
    ...overrides,
  });

  const order = (list: CleanupSortFields[], sort: CleanupSort) =>
    [...list].sort((a, b) => compareCleanupItems(a, b, sort)).map((entry) => entry.name);

  it("sorts by item, repository, reason, and last commit with nulls last", () => {
    const entries = [
      item({
        name: "zeta",
        fullName: "zeta",
        repo: "/ws/beta",
        repoLabel: "beta",
        category: "stale",
        statusLabel: "Stale",
        reason: "2 commits not on default branch",
        lastCommitUnix: NOW - 200 * DAY,
      }),
      item({
        name: "alpha",
        fullName: "alpha",
        repo: "/ws/gamma",
        repoLabel: "gamma",
        category: "remoteDeleted",
        statusLabel: "Remote deleted",
        reason: "origin/alpha was deleted",
        lastCommitUnix: NOW - 10 * DAY,
      }),
      item({
        name: "missing",
        fullName: "/wt/missing",
        repo: "/ws/alpha",
        repoLabel: "alpha",
        category: "merged",
        statusLabel: "Ready to remove",
        reason: "Directory missing",
        lastCommitUnix: null,
      }),
    ];

    expect(order(entries, { key: "item", direction: "ascending" })).toEqual([
      "alpha",
      "missing",
      "zeta",
    ]);
    expect(order(entries, { key: "item", direction: "descending" })).toEqual([
      "zeta",
      "missing",
      "alpha",
    ]);
    expect(order(entries, { key: "repo", direction: "ascending" })).toEqual([
      "missing",
      "zeta",
      "alpha",
    ]);
    expect(order(entries, { key: "reason", direction: "ascending" })).toEqual([
      "missing",
      "alpha",
      "zeta",
    ]);
    expect(order(entries, { key: "reason", direction: "descending" })).toEqual([
      "zeta",
      "alpha",
      "missing",
    ]);
    expect(order(entries, { key: "lastCommit", direction: "ascending" })).toEqual([
      "zeta",
      "alpha",
      "missing",
    ]);
    expect(order(entries, { key: "lastCommit", direction: "descending" })).toEqual([
      "alpha",
      "zeta",
      "missing",
    ]);
  });

  it("toggles direction on the active column and starts ascending on a new column", () => {
    expect(nextCleanupSort({ key: "item", direction: "ascending" }, "item")).toEqual({
      key: "item",
      direction: "descending",
    });
    expect(nextCleanupSort({ key: "item", direction: "descending" }, "lastCommit")).toEqual({
      key: "lastCommit",
      direction: "ascending",
    });
  });
});
