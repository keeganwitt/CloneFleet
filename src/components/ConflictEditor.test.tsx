import { mockIPC } from "@tauri-apps/api/mocks";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ConflictFile } from "../types";
import { ConflictEditor, assembleContent, hasConflictMarkers } from "./ConflictEditor";

const sample: ConflictFile = {
  path: "app.ts",
  raw: "top\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\nbottom\n",
  conflictCount: 1,
  segments: [
    { kind: "context", text: "top\n" },
    {
      kind: "conflict",
      id: 0,
      oursLabel: "HEAD",
      theirsLabel: "main",
      ours: "ours\n",
      base: null,
      theirs: "theirs\n",
    },
    { kind: "context", text: "bottom\n" },
  ],
};

describe("ConflictEditor helpers", () => {
  it("assembles resolved content and detects conflict markers", () => {
    expect(hasConflictMarkers(sample.raw)).toBe(true);
    const merged = assembleContent(sample.segments, {
      0: { state: "bothLR", text: "ours\ntheirs\n" },
    });
    expect(merged).toBe("top\nours\ntheirs\nbottom\n");
    expect(hasConflictMarkers(merged)).toBe(false);
  });
});

describe("ConflictEditor", () => {
  it("resolves a conflict hunk in 3-way view and marks resolved", async () => {
    const user = userEvent.setup();
    const calls: { cmd: string; args: Record<string, unknown> }[] = [];
    mockIPC((cmd, payload) => {
      const args = (payload ?? {}) as Record<string, unknown>;
      calls.push({ cmd, args });
      if (cmd === "read_conflict") return sample;
      if (cmd === "resolve_conflict") {
        return {
          outcome: { status: "succeeded", message: "Marked app.ts as resolved" },
          followUp: null,
          commands: [],
        };
      }
      throw new Error(`unexpected ${cmd}`);
    });

    const onResolved = vi.fn();
    render(
      <ConflictEditor path="/src/repo" file="app.ts" onResolved={onResolved} onClose={() => {}} />,
    );

    expect(await screen.findByText("1 of 1 conflict remaining")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Accept Both (Yours then Theirs) for conflict 1" }),
    );
    expect(screen.getByText("All conflicts resolved")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Apply & mark resolved" }));
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === "resolve_conflict")?.args).toEqual({
        path: "/src/repo",
        file: "app.ts",
        content: "top\nours\ntheirs\nbottom\n",
        markResolved: true,
      }),
    );
    expect(onResolved).toHaveBeenCalledOnce();
  });
});
