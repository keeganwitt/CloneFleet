import { mockIPC } from "@tauri-apps/api/mocks";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { CleanupResult, CloneActivity, CloneReview, CloneRisks } from "../types";
import { InactiveView } from "./InactiveView";

const DAY = 86_400;
const now = Math.floor(Date.now() / 1000);

const noRisks: CloneRisks = {
  hasRemotes: true,
  unpushedBranches: [],
  unpushedDetachedHeads: [],
  stashes: 0,
  dirtyWorktrees: [],
  linkedWorktreesOutside: [],
  nestedRepos: [],
  ignoredFiles: [],
  ignoredFileCount: 0,
};

const activity = (
  commitDaysAgo: number | null,
  activityDaysAgo: number | null,
  risks: Partial<CloneRisks> = {},
): CloneActivity => ({
  identities: ["me@example.com"],
  lastCommitByMeUnix: commitDaysAgo === null ? null : now - commitDaysAgo * DAY,
  lastLocalActivityUnix: activityDaysAgo === null ? null : now - activityDaysAgo * DAY,
  risks: { ...noRisks, ...risks },
  warnings: [],
});

const activities: Record<string, CloneActivity> = {
  "/p/abandoned": activity(400, 400),
  "/p/reference": activity(null, 3),
  "/p/risky": activity(200, 200, {
    stashes: 1,
    ignoredFiles: [".env"],
    ignoredFileCount: 1,
    unpushedDetachedHeads: [{ worktree: "/p/risky", sha: "abcdef0123456789", commits: 1 }],
  }),
  "/p/active": activity(2, 2),
};

function mockBackend({
  confirmed = true,
  onActivity,
}: {
  confirmed?: boolean;
  onActivity?: (path: string) => CloneActivity | Promise<CloneActivity>;
} = {}) {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  mockIPC((cmd, payload) => {
    const args = (payload ?? {}) as Record<string, unknown>;
    calls.push({ cmd, args });
    switch (cmd) {
      case "clone_activity":
        return onActivity ? onActivity(args.path as string) : activities[args.path as string];
      case "review_clone":
        return {
          risks: activities[args.path as string].risks,
          snapshot: "review-snapshot",
        } satisfies CloneReview;
      case "plugin:dialog|message":
        return confirmed
          ? (args.buttons as { OkCancelCustom: [string, string] }).OkCancelCustom[0]
          : "Cancel";
      case "trash_clone":
        return {
          items: [
            {
              item: args.path as string,
              status: "succeeded",
              message: `Moved ${args.path as string} to the Trash`,
            },
          ],
          commands: [],
        } satisfies CleanupResult;
      default:
        throw new Error(`unexpected command ${cmd}`);
    }
  });
  return calls;
}

const paths = Object.keys(activities);

function rowNames(): string[] {
  return screen
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell")[1].firstChild?.textContent ?? "");
}

describe("InactiveView", () => {
  it("waits for Analyze before scanning and allows cancelling an in-progress scan", async () => {
    let releaseFirst: (() => void) | undefined;
    const calls = mockBackend({
      onActivity: (path) =>
        new Promise<CloneActivity>((resolve) => {
          if (!releaseFirst) {
            releaseFirst = () => resolve(activities[path]);
          } else {
            resolve(activities[path]);
          }
        }),
    });
    const user = userEvent.setup();
    render(<InactiveView paths={paths} onRemoved={vi.fn()} />);

    expect(calls).toHaveLength(0);
    expect(
      screen.getByText("Click Analyze to check 4 repositories for inactivity."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Analyze" })).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Analyze" }));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Analyze" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    releaseFirst?.();
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Analyze" })).toBeEnabled();
    expect(screen.getByRole("status")).toHaveTextContent(/cancelled/);
  });

  it("shows clones that pass both filters, with Never for missing dates", async () => {
    mockBackend();
    const user = userEvent.setup();
    render(<InactiveView paths={paths} onRemoved={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Analyze" }));

    await waitFor(() => expect(rowNames()).toEqual(["abandoned", "risky"]));
    expect(screen.getByText("2 of 4 repositories look inactive")).toBeInTheDocument();
    expect(screen.getByText("1 stash")).toBeInTheDocument();
    expect(
      screen.getByText("1 unpushed commit on detached HEAD abcdef0123 in /p/risky"),
    ).toBeInTheDocument();

    await user.click(screen.getByLabelText("Last local activity older than"));
    expect(rowNames()).toEqual(["abandoned", "risky", "reference"]);
    expect(screen.getAllByText("Never")).toHaveLength(1);

    await user.tripleClick(screen.getByLabelText("Days since my last commit"));
    await user.keyboard("300");
    expect(screen.getByLabelText("Days since my last commit")).toHaveValue(300);
    expect(rowNames()).toEqual(["abandoned", "reference"]);
  });

  it("sorts by a column when its header is clicked", async () => {
    mockBackend();
    const user = userEvent.setup();
    render(<InactiveView paths={paths} onRemoved={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Analyze" }));
    await waitFor(() => expect(rowNames()).toEqual(["abandoned", "risky"]));

    await user.click(screen.getByRole("button", { name: /Last local activity/ }));
    expect(rowNames()).toEqual(["risky", "abandoned"]);
    expect(screen.getByRole("columnheader", { name: /Last local activity/ })).toHaveAttribute(
      "aria-sort",
      "descending",
    );
  });

  it("snapshots on review, lists what would be lost, and moves confirmed clones to the Trash", async () => {
    const calls = mockBackend();
    const onRemoved = vi.fn();
    const user = userEvent.setup();
    render(<InactiveView paths={paths} onRemoved={onRemoved} />);
    await user.click(screen.getByRole("button", { name: "Analyze" }));
    await waitFor(() => expect(rowNames()).toEqual(["abandoned", "risky"]));
    expect(calls.some((c) => c.cmd === "review_clone")).toBe(false);

    await user.click(screen.getByLabelText("Select all shown clones"));
    await user.click(screen.getByRole("button", { name: "Review 2 clones" }));
    const dialog = screen.getByRole("dialog", { name: "Review clones to move to Trash" });
    const confirmButton = within(dialog).getByRole("button", { name: "Move 2 clones to Trash" });
    await waitFor(() => expect(confirmButton).toBeEnabled());
    expect(dialog).toHaveTextContent("Local data in 1 clone");
    expect(dialog).toHaveTextContent("Ignored files git can't restore: .env");
    expect(dialog).toHaveTextContent("1 unpushed commit on detached HEAD abcdef0123 in /p/risky");
    expect(calls.filter((c) => c.cmd === "review_clone").map((c) => c.args.path)).toEqual([
      "/p/abandoned",
      "/p/risky",
    ]);
    expect(calls.some((c) => c.cmd === "trash_clone")).toBe(false);
    await user.click(confirmButton);

    await waitFor(() => expect(onRemoved).toHaveBeenCalledWith(["/p/abandoned", "/p/risky"]));
    const trashed = calls.filter((c) => c.cmd === "trash_clone");
    expect(trashed.map((c) => c.args)).toEqual([
      {
        path: "/p/abandoned",
        reviewed: { risks: activities["/p/abandoned"].risks, snapshot: "review-snapshot" },
      },
      {
        path: "/p/risky",
        reviewed: { risks: activities["/p/risky"].risks, snapshot: "review-snapshot" },
      },
    ]);
    expect(screen.queryAllByRole("row")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "View details" }));
    expect(screen.getByRole("dialog", { name: "Cleanup results" })).toHaveTextContent(
      "Moved /p/abandoned to the Trash",
    );
  });

  it("does nothing when the confirmation is cancelled", async () => {
    const calls = mockBackend({ confirmed: false });
    const onRemoved = vi.fn();
    const user = userEvent.setup();
    render(<InactiveView paths={paths} onRemoved={onRemoved} />);
    await user.click(screen.getByRole("button", { name: "Analyze" }));
    await waitFor(() => expect(rowNames()).toEqual(["abandoned", "risky"]));

    await user.click(screen.getByLabelText("Select abandoned"));
    await user.click(screen.getByRole("button", { name: "Review 1 clone" }));
    await user.click(screen.getByRole("button", { name: "Back to selection" }));

    expect(screen.getByLabelText("Select abandoned")).toBeChecked();
    expect(calls.some((c) => c.cmd === "trash_clone")).toBe(false);
    expect(onRemoved).not.toHaveBeenCalled();
  });
});
