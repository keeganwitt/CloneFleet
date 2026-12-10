import { MergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { useEffect, useRef, useState } from "react";
import type { FileDiff } from "../types";
import {
  diffWithWhitespace,
  patchToBeforeAfter,
  type HighlightMode,
  type WhitespaceMode,
} from "../wordDiff";

export type DiffLineKind = "header" | "hunk" | "add" | "delete" | "context" | "note";

export function classifyDiffLine(line: string, inHunk: boolean): DiffLineKind {
  if (line.startsWith("@@")) return "hunk";
  if (!inHunk) return "header";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "delete";
  if (line.startsWith("\\")) return "note";
  return "context";
}

export function classifyPatch(patch: string): [line: string, kind: DiffLineKind][] {
  let inHunk = false;
  return patch
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => {
      if (line.startsWith("diff --git ")) inHunk = false;
      const kind = classifyDiffLine(line, inHunk);
      if (kind === "hunk") inHunk = true;
      return [line, kind];
    });
}

export function DiffView({ patch, truncated }: { patch: string; truncated: boolean }) {
  if (!patch.trim()) return <p className="muted">No textual changes.</p>;
  return (
    <>
      <pre className="diff" aria-label="Diff">
        {classifyPatch(patch)
          .filter(([line, kind]) => kind !== "header" || line.startsWith("Binary files"))
          .map(([line, kind], index) => (
            <div key={index} className={`diff-line diff-${kind}`}>
              {line || " "}
            </div>
          ))}
      </pre>
      {truncated && <p className="muted">Diff truncated; it is too large to show in full.</p>}
    </>
  );
}

export function changeCounts(file: Pick<FileDiff, "additions" | "deletions">): string {
  if (file.additions === null || file.deletions === null) return "binary";
  return `+${file.additions} −${file.deletions}`;
}

const cmDiffTheme = EditorView.theme({
  "&": {
    fontSize: "12px",
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    backgroundColor: "transparent",
    color: "var(--foreground)",
  },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "var(--muted)",
    borderRight: "1px solid var(--border)",
  },
  ".cm-content": {
    padding: "4px 0",
  },
});

export function SideBySideDiffModal({
  files,
  initialIndex = 0,
  onClose,
}: {
  files: FileDiff[];
  initialIndex?: number;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(initialIndex);
  const [whitespace, setWhitespace] = useState<WhitespaceMode>("none");
  const [highlight, setHighlight] = useState<HighlightMode>("words");
  const [collapseUnchanged, setCollapseUnchanged] = useState(true);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  const file = files[index] ?? files[0];
  const patch = file?.patch ?? "";

  useEffect(() => {
    const parent = mountRef.current;
    if (!parent || !patch.trim()) return;
    parent.innerHTML = "";
    const { before, after } = patchToBeforeAfter(patch);
    const shared = [
      lineNumbers(),
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      EditorView.lineWrapping,
      cmDiffTheme,
    ];
    const view = new MergeView({
      parent,
      a: { doc: before, extensions: shared },
      b: { doc: after, extensions: shared },
      highlightChanges: highlight === "words",
      gutter: true,
      collapseUnchanged: collapseUnchanged ? { margin: 3, minSize: 4 } : undefined,
      diffConfig:
        whitespace === "none"
          ? { scanLimit: 1000 }
          : { override: (a, b) => diffWithWhitespace(a, b, whitespace) },
    });
    return () => {
      view.destroy();
    };
  }, [patch, whitespace, highlight, collapseUnchanged]);

  if (!file) return null;
  const title = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;

  return (
    <dialog
      ref={dialogRef}
      className="conflict-dialog"
      aria-label={`Side-by-side diff for ${file.path}`}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="conflict-editor">
        <div className="toolbar conflict-header">
          <code>{title}</code>
          <span className="muted">{changeCounts(file)}</span>
          {files.length > 1 && (
            <div className="conflict-toolbar-actions">
              <button
                disabled={index <= 0}
                aria-label="Previous file"
                onClick={() => setIndex((i) => Math.max(0, i - 1))}
              >
                ‹ Prev
              </button>
              <span className="muted">
                {index + 1} / {files.length}
              </span>
              <button
                disabled={index >= files.length - 1}
                aria-label="Next file"
                onClick={() => setIndex((i) => Math.min(files.length - 1, i + 1))}
              >
                Next ›
              </button>
            </div>
          )}
          <span className="spacer" />
          <div className="conflict-toolbar-actions">
            <label>
              <input
                type="checkbox"
                checked={collapseUnchanged}
                onChange={(event) => setCollapseUnchanged(event.target.checked)}
              />{" "}
              Collapse unchanged
            </label>
            <select
              aria-label="Ignore differences"
              value={whitespace}
              onChange={(event) => setWhitespace(event.target.value as WhitespaceMode)}
            >
              <option value="none">Ignore: None</option>
              <option value="trim">Ignore: Trim whitespaces</option>
              <option value="ignore">Ignore: Whitespaces</option>
            </select>
            <select
              aria-label="Highlight differences"
              value={highlight}
              onChange={(event) => setHighlight(event.target.value as HighlightMode)}
            >
              <option value="words">Highlight: Words</option>
              <option value="lines">Highlight: Lines</option>
            </select>
            <button onClick={onClose}>Close</button>
          </div>
        </div>

        <div className="conflict-body">
          {!patch.trim() ? (
            <p className="muted" style={{ padding: "16px" }}>
              No textual changes.
            </p>
          ) : (
            <div className="cm-merge-host">
              <div className="sbs-header">
                <div className="sbs-col-head">Before</div>
                <div className="sbs-col-head">After</div>
              </div>
              <div ref={mountRef} className="cm-merge-mount" />
            </div>
          )}
          {file.truncated && (
            <p className="muted" style={{ padding: "8px 12px" }}>
              Diff truncated; it is too large to show in full.
            </p>
          )}
        </div>
      </div>
    </dialog>
  );
}

export function FileDiffList({ files }: { files: FileDiff[] }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set(files.length <= 5 ? files.map((f) => f.path) : []),
  );
  const [modalIndex, setModalIndex] = useState<number>();
  if (files.length === 0) return <p className="muted">No file changes.</p>;
  const setFile = (path: string, isOpen: boolean) =>
    setOpen((current) => {
      if (current.has(path) === isOpen) return current;
      const next = new Set(current);
      if (isOpen) next.add(path);
      else next.delete(path);
      return next;
    });
  return (
    <div className="file-diffs">
      {files.length > 1 && (
        <div className="toolbar">
          <button
            className="link"
            disabled={open.size === files.length}
            onClick={() => setOpen(new Set(files.map((f) => f.path)))}
          >
            Expand all
          </button>
          <button className="link" disabled={open.size === 0} onClick={() => setOpen(new Set())}>
            Collapse all
          </button>
        </div>
      )}
      {files.map((file, idx) => (
        <details
          key={file.path}
          className="file-diff"
          open={open.has(file.path)}
          onToggle={(event) => setFile(file.path, event.currentTarget.open)}
        >
          <summary>
            <code>{file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}</code>
            <span className="muted">{changeCounts(file)}</span>
            <button
              type="button"
              className="link sbs-open-btn"
              aria-label={`Open side-by-side diff for ${file.path}`}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setModalIndex(idx);
              }}
            >
              Side-by-side
            </button>
          </summary>
          <DiffView patch={file.patch} truncated={file.truncated} />
        </details>
      ))}
      {modalIndex !== undefined && (
        <SideBySideDiffModal
          files={files}
          initialIndex={modalIndex}
          onClose={() => setModalIndex(undefined)}
        />
      )}
    </div>
  );
}
