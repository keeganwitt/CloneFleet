import { mockIPC } from "@tauri-apps/api/mocks";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ConflictFile } from "../types";
import { ConflictEditor, assembleContent, diffWords, hasConflictMarkers } from "./ConflictEditor";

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
      base: "base\n",
      theirs: "theirs\n",
    },
    { kind: "context", text: "bottom\n" },
  ],
};

describe("ConflictEditor helpers", () => {
  it("assembles resolved content and detects conflict markers", () => {
    expect(hasConflictMarkers(sample.raw)).toBe(true);
    const merged = assembleContent(sample.segments, {
      0: { resolved: true, leftDone: true, rightDone: true, text: "ours\ntheirs\n" },
    });
    expect(merged).toBe("top\nours\ntheirs\nbottom\n");
    expect(hasConflictMarkers(merged)).toBe(false);
  });

  it("highlights changed words and respects whitespace ignore modes", () => {
    const words = diffWords(
      "export const subject = 'Hi there';",
      "export const subject = 'Hello';",
      "none",
    );
    expect(words.filter((s) => s.changed).map((s) => s.text)).toEqual(["Hi there"]);

    const trimmed = diffWords("  hello  \n", "hello\n", "trim");
    expect(trimmed.some((s) => s.changed)).toBe(false);

    const ignored = diffWords("a   +   b", "a + b", "ignore");
    expect(ignored.some((s) => s.changed)).toBe(false);

    const strict = diffWords("a   +   b", "a + b", "none");
    expect(strict.some((s) => s.changed)).toBe(true);
  });
});

describe("ConflictEditor", () => {
  it("prefills base in Result, accepts Left then Right via gutter arrows, and applies changes", async () => {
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

    expect(await screen.findByText("1 conflict")).toBeInTheDocument();
    expect(screen.getByLabelText("Result for conflict 1")).toHaveValue("base\n");

    await user.click(screen.getByRole("button", { name: "Accept Left for conflict 1" }));
    expect(screen.getByLabelText("Result for conflict 1")).toHaveValue("ours\n");
    expect(screen.getByText("All conflicts resolved")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Accept Right for conflict 1" }));
    expect(screen.getByLabelText("Result for conflict 1")).toHaveValue("ours\ntheirs\n");

    await user.click(screen.getByRole("button", { name: "Apply Changes" }));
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

  it("resolves and applies the entire file in one click with Accept Yours / Accept Theirs", async () => {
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

    await user.click(await screen.findByRole("button", { name: "Accept Theirs" }));
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === "resolve_conflict")?.args).toEqual({
        path: "/src/repo",
        file: "app.ts",
        content: "top\ntheirs\nbottom\n",
        markResolved: true,
      }),
    );
    expect(onResolved).toHaveBeenCalledOnce();
  });
});
