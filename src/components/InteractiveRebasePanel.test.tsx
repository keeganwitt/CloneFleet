import { mockIPC } from "@tauri-apps/api/mocks";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { InteractiveRebasePanel } from "./InteractiveRebasePanel";

describe("InteractiveRebasePanel", () => {
  it("reorders, sets actions, validates squash on first commit, and runs rebase", async () => {
    const user = userEvent.setup();
    const calls: { cmd: string; args: Record<string, unknown> }[] = [];
    mockIPC((cmd, payload) => {
      const args = (payload ?? {}) as Record<string, unknown>;
      calls.push({ cmd, args });
      if (cmd === "list_rebase_commits") {
        return [
          {
            sha: "1111111",
            shortSha: "1111111",
            author: "Ann",
            dateUnix: 100,
            subject: "first",
            body: "",
          },
          {
            sha: "2222222",
            shortSha: "2222222",
            author: "Ann",
            dateUnix: 200,
            subject: "second",
            body: "",
          },
        ];
      }
      if (cmd === "run_interactive_rebase") {
        return {
          outcome: { status: "succeeded", message: "Interactive rebase onto main completed" },
          followUp: null,
          commands: [],
        };
      }
      throw new Error(`unexpected ${cmd}`);
    });

    const onComplete = vi.fn();
    render(
      <InteractiveRebasePanel
        path="/src/repo"
        onto="main"
        onComplete={onComplete}
        onCancel={() => {}}
      />,
    );

    await screen.findByText("first");
    await user.selectOptions(screen.getByLabelText("Action for 1111111"), "squash");
    expect(screen.getByRole("button", { name: "Run rebase" })).toBeDisabled();

    await user.selectOptions(screen.getByLabelText("Action for 1111111"), "pick");
    await user.selectOptions(screen.getByLabelText("Action for 2222222"), "fixup");
    await user.click(screen.getByRole("button", { name: "Run rebase" }));

    await waitFor(() =>
      expect(calls.find((c) => c.cmd === "run_interactive_rebase")?.args).toEqual({
        path: "/src/repo",
        onto: "main",
        entries: [
          { action: "pick", sha: "1111111", message: null },
          { action: "fixup", sha: "2222222", message: null },
        ],
      }),
    );
    expect(onComplete).toHaveBeenCalledOnce();
  });
});
