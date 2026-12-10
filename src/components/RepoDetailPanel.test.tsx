import { mockIPC } from "@tauri-apps/api/mocks";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { BranchDiff, BranchInfo, BranchSettings, RepoSummary } from "../types";
import { RepoDetailPanel, type DetailTab } from "./RepoDetailPanel";

const now = Math.floor(Date.now() / 1000);

const summary: RepoSummary = {
  branch: "main",
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  trackedChanges: 1,
  untracked: 1,
  conflicts: 0,
  operation: null,
  lastFetchUnix: now,
  defaultBranch: "main",
  mainBranches: ["main"],
  defaultOverridden: false,
  hasRemotes: true,
};

const branch = (name: string, overrides: Partial<BranchInfo> = {}): BranchInfo => ({
  name,
  sha: `${name}-sha`,
  upstream: null,
  upstreamGone: false,
  lastCommitUnix: now - 86_400,
  author: "Ann",
  subject: `Work on ${name}`,
  uniqueCommits: 1,
  containedInRemote: null,
  merged: null,
  protection: null,
  worktree: null,
  ...overrides,
});

const diff: BranchDiff = {
  branch: "feature",
  base: "origin/main",
  commits: [
    {
      sha: "abcdef1234567",
      author: "Ann",
      dateUnix: now - 3600,
      subject: "Add feature",
      body: "Why it matters.\n\nDetails on a second paragraph.",
    },
    { sha: "1234567abcdef", author: "Bob", dateUnix: now - 7200, subject: "Tidy", body: "" },
  ],
  commitsTruncated: false,
  files: [
    {
      path: "feature.txt",
      oldPath: null,
      additions: 1,
      deletions: 0,
      patch: "diff --git a/feature.txt b/feature.txt\n@@ -0,0 +1 @@\n+hello\n",
      truncated: false,
    },
  ],
};

function mockBackend(settings: BranchSettings = { primary: null, additional: [] }) {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  mockIPC((cmd, payload) => {
    const args = (payload ?? {}) as Record<string, unknown>;
    calls.push({ cmd, args });
    switch (cmd) {
      case "list_changes":
        return [
          { path: "app.ts", originalPath: null, kind: "modified", staged: false, unstaged: true },
          {
            path: "notes.md",
            originalPath: null,
            kind: "untracked",
            staged: false,
            unstaged: true,
          },
        ];
      case "working_file_diff":
        return {
          path: args.file,
          oldPath: null,
          additions: 2,
          deletions: 1,
          patch: "diff --git a/app.ts b/app.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more\n",
          truncated: false,
        };
      case "analyze_branches":
        return {
          defaultBranch: "main",
          bases: ["origin/main"],
          branches: [branch("main", { protection: "default" }), branch("feature")],
          worktrees: [],
          warnings: [],
        };
      case "branch_diff":
        return diff;
      case "get_branch_settings":
        return settings;
      case "list_branch_names":
        return ["2.x", "dev", "feature", "main"];
      case "set_branch_settings":
        return null;
      case "list_remotes":
        return [{ name: "origin", fetchUrl: "git@gitlab-work:team/repo.git", pushUrl: null }];
      case "open_repo":
        if (args.target === "editor") throw "Choose an editor in Settings first";
        return null;
      case "open_web":
        return null;
      case "stage_files":
        return {
          outcome: { status: "succeeded", message: "Staged 1 file" },
          followUp: null,
          commands: [],
        };
      case "discard_changes":
        return {
          outcome: { status: "succeeded", message: "Discarded changes in 1 file" },
          followUp: null,
          commands: [],
        };
      case "run_action":
        return {
          outcome: { status: "succeeded", message: "Committed abc1234" },
          followUp: null,
          commands: [],
        };
      case "list_stashes":
        return [{ index: 0, sha: "stash0", createdUnix: now - 600, message: "On main: wip" }];
      case "stash_diff":
        return [
          {
            path: "app.ts",
            oldPath: null,
            additions: 1,
            deletions: 0,
            patch: "diff --git a/app.ts b/app.ts\n@@ -1 +1,2 @@\n+stashed\n",
            truncated: false,
          },
        ];
      case "stash_apply":
        return {
          outcome: {
            status: "succeeded",
            message: args.pop ? "Popped On main: wip" : "Applied On main: wip",
          },
          followUp: null,
          commands: [],
        };
      case "stash_branch":
        return {
          outcome: { status: "succeeded", message: `Created branch ${args.branch}` },
          followUp: null,
          commands: [],
        };
      case "delete_branches":
        return {
          items: (args.branches as string[]).map((item) => ({
            item,
            status: "succeeded",
            message: `Deleted ${item}`,
          })),
          commands: [],
        };
      case "list_submodules":
        return [{ path: "libs/core", sha: "abc123456789", state: "outOfSync", describe: "v1.2" }];
      case "plugin:dialog|message":
        return (args.buttons as { OkCancelCustom: [string, string] }).OkCancelCustom[0];
      default:
        throw new Error(`unexpected ${cmd}`);
    }
  });
  return calls;
}

function Harness({ initialTab, initialBranch }: { initialTab: DetailTab; initialBranch?: string }) {
  const [tab, setTab] = useState(initialTab);
  const [branchName, setBranch] = useState(initialBranch);
  return (
    <RepoDetailPanel
      path="/src/repo"
      summary={summary}
      webHosts={[{ host: "gitlab-work", webUrl: "https://gitlab.example.com" }]}
      tab={tab}
      branch={branchName}
      onTabChange={setTab}
      onBranchChange={setBranch}
      onClose={() => {}}
      onSettingsSaved={onSaved}
    />
  );
}

const onSaved = vi.fn();

describe("RepoDetailPanel", () => {
  it("shows the diff for a selected changed file", async () => {
    const user = userEvent.setup();
    const calls = mockBackend();
    render(<Harness initialTab="changes" />);
    await user.click(await screen.findByRole("button", { name: "notes.md" }));

    expect(await screen.findByText("+more")).toBeInTheDocument();
    expect(screen.getByText("+2 −1")).toBeInTheDocument();
    const closeDiff = screen.getByRole("button", { name: "Close diff for notes.md" });
    expect(closeDiff).toHaveTextContent("Close");
    await user.click(closeDiff);
    expect(screen.queryByText("+more")).not.toBeInTheDocument();
    expect(screen.getByText("Select a file to see its changes.")).toBeInTheDocument();
    expect(calls.find((c) => c.cmd === "working_file_diff")?.args).toEqual({
      path: "/src/repo",
      file: "notes.md",
      untracked: true,
    });
  });

  it("lists branches and shows a selected branch's commits and changes", async () => {
    const user = userEvent.setup();
    const calls = mockBackend();
    render(<Harness initialTab="branches" />);
    await user.click(await screen.findByRole("button", { name: "feature" }));

    expect(await screen.findByText("2 commits not on origin/main")).toBeInTheDocument();
    expect(screen.getByText("Add feature")).toBeInTheDocument();
    expect(screen.getByText("abcdef12")).toBeInTheDocument();
    const body = screen.getByText(/Why it matters\./);
    expect(body).not.toBeVisible();
    await user.click(screen.getByText("Add feature"));
    expect(body).toBeVisible();
    expect(body.textContent).toBe("Why it matters.\n\nDetails on a second paragraph.");
    expect(screen.getByText("Tidy").closest("details")).toBeNull();
    expect(screen.getByText("+hello")).toBeInTheDocument();
    expect(calls.find((c) => c.cmd === "branch_diff")?.args).toEqual({
      path: "/src/repo",
      branch: "feature",
      base: null,
    });
    expect(calls.find((c) => c.cmd === "analyze_branches")?.args).toEqual({
      path: "/src/repo",
      fetch: false,
    });
  });

  it("opens directly to a requested branch", async () => {
    mockBackend();
    render(<Harness initialTab="branches" initialBranch="feature" />);
    expect(await screen.findByText("Add feature")).toBeInTheDocument();
  });

  it("saves main branch settings", async () => {
    const user = userEvent.setup();
    const calls = mockBackend({ primary: null, additional: ["2.x"] });
    render(<Harness initialTab="mainBranches" />);
    await user.selectOptions(await screen.findByLabelText("Primary branch"), "dev");
    expect(screen.getByRole("option", { name: "Remote default (main)" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "2.x" })).toBeChecked();
    expect(screen.queryByRole("checkbox", { name: "dev" })).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Filter branches"), "fea");
    await user.click(screen.getByRole("checkbox", { name: "feature" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(calls.find((c) => c.cmd === "set_branch_settings")?.args).toEqual({
      path: "/src/repo",
      settings: { primary: "dev", additional: ["2.x", "feature"] },
    });
    expect(within(screen.getByRole("tabpanel")).getByRole("status")).toHaveTextContent("Saved");
  });

  it("resets to the remote default", async () => {
    const user = userEvent.setup();
    const calls = mockBackend({ primary: "dev", additional: ["2.x"] });
    render(<Harness initialTab="mainBranches" />);
    await user.click(await screen.findByRole("button", { name: "Reset to remote default" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === "set_branch_settings")?.args).toEqual({
        path: "/src/repo",
        settings: { primary: null, additional: [] },
      }),
    );
  });

  it("opens the repository in other apps and on the web", async () => {
    const user = userEvent.setup();
    const calls = mockBackend();
    render(<Harness initialTab="changes" />);
    const open = screen.getByRole("group", { name: "Open in" });
    await user.click(within(open).getByRole("button", { name: "Terminal" }));
    await waitFor(() => expect(within(open).getByRole("button", { name: "Web" })).toBeEnabled());
    await user.click(within(open).getByRole("button", { name: "Web" }));
    await user.click(within(open).getByRole("button", { name: "Editor" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Choose an editor in Settings first",
    );
    expect(calls.filter((c) => c.cmd === "open_repo").map((c) => c.args)).toEqual([
      { path: "/src/repo", target: "terminal" },
      { path: "/src/repo", target: "editor" },
    ]);
    expect(calls.find((c) => c.cmd === "open_web")?.args).toEqual({
      url: "https://gitlab.example.com/team/repo",
    });
  });

  it("switches tabs", async () => {
    const user = userEvent.setup();
    mockBackend();
    render(<Harness initialTab="changes" />);
    await user.click(screen.getByRole("tab", { name: "Main branches" }));
    expect(await screen.findByLabelText("Primary branch")).toBeInTheDocument();
  });

  it("stages, commits untracked files, and discards changes", async () => {
    const user = userEvent.setup();
    const calls = mockBackend();
    render(<Harness initialTab="changes" />);

    await user.click(await screen.findByRole("button", { name: "Stage notes.md" }));
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === "stage_files")?.args).toEqual({
        path: "/src/repo",
        files: ["notes.md"],
      }),
    );

    await user.type(screen.getByLabelText("Commit message"), "Add notes");
    await user.click(screen.getByRole("button", { name: "Commit" }));
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === "run_action")?.args).toEqual({
        path: "/src/repo",
        action: {
          type: "commit",
          message: "Add notes",
          includeUntracked: true,
          stagedOnly: false,
        },
        runId: null,
      }),
    );

    await user.click(screen.getByRole("button", { name: "Discard app.ts" }));
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === "discard_changes")?.args).toEqual({
        path: "/src/repo",
        files: ["app.ts"],
      }),
    );
  });

  it("manages stashes: previews diff, applies, branches, and creates stashes", async () => {
    const user = userEvent.setup();
    const calls = mockBackend();
    render(<Harness initialTab="stashes" />);

    await user.click(await screen.findByRole("button", { name: /stash@\{0\}/ }));
    expect(await screen.findByText("1 file in stash")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Apply stash 0" }));
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === "stash_apply")?.args).toEqual({
        path: "/src/repo",
        sha: "stash0",
        pop: false,
      }),
    );

    await user.click(screen.getByRole("button", { name: "Branch from stash 0" }));
    await user.type(screen.getByLabelText("New branch name from stash"), "saved-work");
    await user.click(screen.getByRole("button", { name: "Create branch" }));
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === "stash_branch")?.args).toEqual({
        path: "/src/repo",
        sha: "stash0",
        branch: "saved-work",
      }),
    );

    await user.type(screen.getByLabelText("Stash message"), "checkpoint");
    await user.click(screen.getByLabelText("Include untracked"));
    await user.click(screen.getByRole("button", { name: "Stash changes" }));
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === "run_action")?.args).toEqual({
        path: "/src/repo",
        action: { type: "stash", message: "checkpoint", includeUntracked: true },
        runId: null,
      }),
    );
  });

  it("creates, switches, rebases, compares against a chosen base, and deletes branches", async () => {
    const user = userEvent.setup();
    const calls = mockBackend();
    render(<Harness initialTab="branches" initialBranch="feature" />);

    await screen.findByText("Add feature");
    await user.selectOptions(screen.getByLabelText("Compare base"), "main");
    await waitFor(() =>
      expect(calls.some((c) => c.cmd === "branch_diff" && c.args.base === "main")).toBe(true),
    );

    await user.type(screen.getByLabelText("New branch name"), "topic");
    await user.click(screen.getByRole("button", { name: "Create branch" }));
    await waitFor(() =>
      expect(
        calls.some(
          (c) =>
            c.cmd === "run_action" &&
            (c.args.action as { type: string; name?: string }).type === "createBranch" &&
            (c.args.action as { type: string; name?: string }).name === "topic",
        ),
      ).toBe(true),
    );

    await user.click(screen.getByRole("button", { name: "Rebase" }));
    await waitFor(() =>
      expect(
        calls.some(
          (c) =>
            c.cmd === "run_action" &&
            (c.args.action as { type: string; target?: string }).type === "rebaseOnto" &&
            (c.args.action as { type: string; target?: string }).target === "origin/main",
        ),
      ).toBe(true),
    );

    await user.click(screen.getByRole("button", { name: "Delete feature" }));
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === "delete_branches")?.args).toEqual({
        path: "/src/repo",
        branches: ["feature"],
        allowUnmerged: true,
      }),
    );
  });

  it("shows an abort banner when a git operation is in progress", async () => {
    const user = userEvent.setup();
    const calls = mockBackend();
    render(
      <RepoDetailPanel
        path="/src/repo"
        summary={{ ...summary, operation: "rebase" }}
        tab="changes"
        onTabChange={() => {}}
        onBranchChange={() => {}}
        onClose={() => {}}
        onSettingsSaved={() => {}}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Abort rebase" }));
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === "run_action")?.args).toEqual({
        path: "/src/repo",
        action: { type: "abortOperation" },
        runId: null,
      }),
    );
  });

  it("lists submodules and runs maintenance actions", async () => {
    const user = userEvent.setup();
    const calls = mockBackend();
    render(<Harness initialTab="maintenance" />);

    expect(await screen.findByText("libs/core")).toBeInTheDocument();
    expect(screen.getByText("out of sync")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Update submodules" }));
    await user.click(screen.getByRole("button", { name: "Run git gc" }));
    await user.click(screen.getByRole("button", { name: "Git LFS prune" }));

    await waitFor(() =>
      expect(
        calls
          .filter((c) => c.cmd === "run_action")
          .map((c) => (c.args.action as { type: string }).type),
      ).toEqual(["updateSubmodules", "runGc", "lfsPrune"]),
    );
  });
});
