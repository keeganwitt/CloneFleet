import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { recordAction } from "../activityLog";
import { api } from "../api";
import type { ConflictFile, ConflictSegment, Outcome } from "../types";
import { diffWords, type DiffSpan, type HighlightMode, type WhitespaceMode } from "../wordDiff";

export { diffWords };

export interface HunkState {
  resolved: boolean;
  leftDone: boolean;
  rightDone: boolean;
  text: string;
}

const cmEditorTheme = EditorView.theme({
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
    padding: "6px 0",
  },
});

function CodeMirrorFullEditor({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (next: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          history(),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          EditorView.lineWrapping,
          EditorState.readOnly.of(disabled),
          cmEditorTheme,
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              onChangeRef.current(update.state.doc.toString());
            }
          }),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Mount once per full-mode toggle; external resets sync below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({ changes: { from: 0, to: current.length, insert: value } });
    }
  }, [value]);

  return <div ref={hostRef} className="cm-full-editor" aria-label="Merged file content" />;
}

function HighlightedCode({
  text,
  reference,
  highlight,
  whitespace,
}: {
  text: string;
  reference: string;
  highlight: HighlightMode;
  whitespace: WhitespaceMode;
}) {
  if (highlight === "lines") {
    return <pre className="jb-code jb-side-code">{text}</pre>;
  }
  const spans = diffWords(text, reference, whitespace);
  return (
    <pre className="jb-code jb-side-code">
      {spans.map((span, idx) =>
        span.changed ? (
          <mark key={idx} className="jb-word-diff">
            {span.text}
          </mark>
        ) : (
          <span key={idx}>{span.text}</span>
        ),
      )}
    </pre>
  );
}

function combineResultSpans(
  text: string,
  ours: string,
  theirs: string,
  whitespace: WhitespaceMode,
): DiffSpan[] {
  const vsOurs = diffWords(text, ours, whitespace);
  const vsTheirs = diffWords(text, theirs, whitespace);
  const theirsChanged = new Set<number>();
  let pos = 0;
  for (const s of vsTheirs) {
    if (s.changed) {
      for (let i = pos; i < pos + s.text.length; i++) theirsChanged.add(i);
    }
    pos += s.text.length;
  }
  const combined: DiffSpan[] = [];
  let offset = 0;
  for (const span of vsOurs) {
    const start = offset;
    offset += span.text.length;
    let differsTheirs = false;
    for (let i = start; i < offset; i++) {
      if (theirsChanged.has(i)) {
        differsTheirs = true;
        break;
      }
    }
    combined.push({ text: span.text, changed: span.changed || differsTheirs });
  }
  return combined;
}

function ResultBackdrop({
  text,
  ours,
  theirs,
  resolved,
  highlight,
  whitespace,
}: {
  text: string;
  ours: string;
  theirs: string;
  resolved: boolean;
  highlight: HighlightMode;
  whitespace: WhitespaceMode;
}) {
  if (resolved || highlight === "lines") {
    return (
      <pre className="jb-code jb-result-backdrop" aria-hidden="true">
        {text}
        {"\n"}
      </pre>
    );
  }
  const spans = combineResultSpans(text, ours, theirs, whitespace);
  return (
    <pre className="jb-code jb-result-backdrop" aria-hidden="true">
      {spans.map((span, idx) =>
        span.changed ? (
          <mark key={idx} className="jb-word-diff">
            {span.text}
          </mark>
        ) : (
          <span key={idx}>{span.text}</span>
        ),
      )}
      {"\n"}
    </pre>
  );
}

interface Props {
  path: string;
  file: string;
  onResolved: () => void;
  onClose: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unresolvedRaw(segment: Extract<ConflictSegment, { kind: "conflict" }>): string {
  const basePart = segment.base !== null ? `|||||||\n${segment.base}` : "";
  return `<<<<<<< ${segment.oursLabel}\n${segment.ours}${basePart}=======\n${segment.theirs}>>>>>>> ${segment.theirsLabel}\n`;
}

export function assembleContent(
  segments: ConflictSegment[],
  states: Record<number, HunkState>,
): string {
  return segments
    .map((segment) => {
      if (segment.kind === "context") return segment.text;
      const state = states[segment.id];
      if (!state || !state.resolved) return unresolvedRaw(segment);
      return state.text;
    })
    .join("");
}

export function hasConflictMarkers(content: string): boolean {
  return /^(<{7}|={7}|>{7})/m.test(content);
}

function initialStates(segments: ConflictSegment[]): Record<number, HunkState> {
  const map: Record<number, HunkState> = {};
  for (const seg of segments) {
    if (seg.kind === "conflict") {
      map[seg.id] = {
        resolved: false,
        leftDone: false,
        rightDone: false,
        text: seg.base ?? "",
      };
    }
  }
  return map;
}

export function ConflictEditor({ path, file, onResolved, onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [loaded, setLoaded] = useState<
    | { status: "loading" }
    | { status: "error"; error: string }
    | { status: "loaded"; data: ConflictFile }
  >({ status: "loading" });
  const [states, setStates] = useState<Record<number, HunkState>>({});
  const [whitespace, setWhitespace] = useState<WhitespaceMode>("none");
  const [highlight, setHighlight] = useState<HighlightMode>("words");
  const [fullMode, setFullMode] = useState(false);
  const [fullText, setFullText] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Outcome>();

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    api.readConflict(path, file).then(
      (data) => {
        if (cancelled) return;
        setLoaded({ status: "loaded", data });
        setStates(initialStates(data.segments));
        setFullText(data.raw);
      },
      (error) => !cancelled && setLoaded({ status: "error", error: errorMessage(error) }),
    );
    return () => {
      cancelled = true;
    };
  }, [path, file]);

  const wrapDialog = (content: ReactNode) => (
    <dialog
      ref={dialogRef}
      className="conflict-dialog"
      aria-label={`Merge revisions for ${file}`}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      {content}
    </dialog>
  );

  if (loaded.status === "loading") {
    return wrapDialog(
      <div className="conflict-editor">
        <div className="toolbar conflict-header">
          <code>{file}</code>
          <span className="spacer" />
          <button onClick={onClose}>Close</button>
        </div>
        <p className="muted">Loading conflicted file…</p>
      </div>,
    );
  }
  if (loaded.status === "error") {
    return wrapDialog(
      <div className="conflict-editor">
        <div className="toolbar conflict-header">
          <code>{file}</code>
          <span className="spacer" />
          <button onClick={onClose}>Close</button>
        </div>
        <p className="error">{loaded.error}</p>
      </div>,
    );
  }

  const { segments, conflictCount } = loaded.data;
  const conflicts = segments.filter(
    (s): s is Extract<ConflictSegment, { kind: "conflict" }> => s.kind === "conflict",
  );
  const firstConflict = conflicts[0];
  const oursLabel = firstConflict?.oursLabel || "";
  const theirsLabel = firstConflict?.theirsLabel || "";

  const unresolvedCount = conflicts.filter((c) => !states[c.id]?.resolved).length;
  const currentContent = fullMode ? fullText : assembleContent(segments, states);

  const acceptSide = (
    seg: Extract<ConflictSegment, { kind: "conflict" }>,
    side: "left" | "right",
  ) => {
    setStates((prev) => {
      const cur = prev[seg.id] ?? {
        resolved: false,
        leftDone: false,
        rightDone: false,
        text: seg.base ?? "",
      };
      const addition = side === "left" ? seg.ours : seg.theirs;
      const nextText = cur.resolved ? cur.text + addition : addition;
      return {
        ...prev,
        [seg.id]: {
          resolved: true,
          leftDone: cur.leftDone || side === "left",
          rightDone: cur.rightDone || side === "right",
          text: nextText,
        },
      };
    });
  };

  const ignoreSide = (
    seg: Extract<ConflictSegment, { kind: "conflict" }>,
    side: "left" | "right",
  ) => {
    setStates((prev) => {
      const cur = prev[seg.id] ?? {
        resolved: false,
        leftDone: false,
        rightDone: false,
        text: seg.base ?? "",
      };
      const leftDone = cur.leftDone || side === "left";
      const rightDone = cur.rightDone || side === "right";
      return {
        ...prev,
        [seg.id]: {
          resolved: cur.resolved || (leftDone && rightDone),
          leftDone,
          rightDone,
          text: cur.text,
        },
      };
    });
  };

  const acceptAllAndApply = async (side: "left" | "right") => {
    const next: Record<number, HunkState> = {};
    for (const c of conflicts) {
      next[c.id] = {
        resolved: true,
        leftDone: true,
        rightDone: true,
        text: side === "left" ? c.ours : c.theirs,
      };
    }
    setStates(next);
    const content = assembleContent(segments, next);
    setFullText(content);
    setBusy(true);
    setFeedback(undefined);
    try {
      const label = side === "left" ? "Accept Yours" : "Accept Theirs";
      const result = await api.resolveConflict(path, file, content, true);
      recordAction(path, label, result.outcome, result.commands);
      setFeedback(result.outcome);
      if (result.outcome.status === "succeeded") {
        onResolved();
      }
    } catch (error) {
      setFeedback({ status: "failed", message: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const resetAll = () => {
    setStates(initialStates(segments));
    setFullText(loaded.data.raw);
  };

  const toggleFullMode = () => {
    if (!fullMode) {
      setFullText(assembleContent(segments, states));
      setFullMode(true);
    } else {
      setFullMode(false);
    }
  };

  const handleSave = async (markResolved: boolean, closeAfter = false) => {
    if (markResolved && hasConflictMarkers(currentContent)) {
      const proceed = await api.confirmDestructive(
        `${file} still contains conflict markers (<<<<<<< / ======= / >>>>>>>).\n\nApply changes anyway?`,
        "Apply anyway",
      );
      if (!proceed) return;
    }
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await api.resolveConflict(path, file, currentContent, markResolved);
      recordAction(
        path,
        markResolved ? "Resolve conflict" : "Save conflict file",
        result.outcome,
        result.commands,
      );
      setFeedback(result.outcome);
      if (result.outcome.status === "succeeded") {
        if (markResolved) onResolved();
        else if (closeAfter) onClose();
      }
    } catch (error) {
      setFeedback({ status: "failed", message: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  return wrapDialog(
    <div className="conflict-editor">
      <div className="toolbar conflict-header">
        <strong>Merge Revisions</strong>
        <code className="muted">{file}</code>
        <span className="spacer" />
        <div className="conflict-toolbar-actions">
          {conflictCount > 0 && !fullMode && (
            <>
              <select
                aria-label="Ignore differences"
                value={whitespace}
                disabled={busy}
                onChange={(event) => setWhitespace(event.target.value as WhitespaceMode)}
              >
                <option value="none">Ignore: None</option>
                <option value="trim">Ignore: Trim whitespaces</option>
                <option value="ignore">Ignore: Whitespaces</option>
              </select>
              <select
                aria-label="Highlight differences"
                value={highlight}
                disabled={busy}
                onChange={(event) => setHighlight(event.target.value as HighlightMode)}
              >
                <option value="words">Highlight: Words</option>
                <option value="lines">Highlight: Lines</option>
              </select>
            </>
          )}
          {conflictCount > 0 && (
            <button disabled={busy} onClick={resetAll}>
              Reset
            </button>
          )}
          <button disabled={busy} onClick={toggleFullMode}>
            {fullMode ? "3-way merge" : "Full file"}
          </button>
          <span className={unresolvedCount === 0 ? "outcome-succeeded" : "muted"} role="status">
            {conflictCount === 0
              ? "No conflicts"
              : unresolvedCount === 0
                ? "All conflicts resolved"
                : `${unresolvedCount} conflict${unresolvedCount === 1 ? "" : "s"}`}
          </span>
        </div>
      </div>

      {feedback && (
        <p className={`outcome-${feedback.status}`} role="status">
          {feedback.message}
        </p>
      )}

      <div className="conflict-body">
        {fullMode || conflictCount === 0 ? (
          <CodeMirrorFullEditor
            value={currentContent}
            disabled={busy}
            onChange={(next) => {
              setFullMode(true);
              setFullText(next);
            }}
          />
        ) : (
          <div className="jb-merge">
            <div className="jb-merge-header">
              <div className="jb-col-head">
                Yours
                {oursLabel ? (
                  <>
                    {" "}
                    <span className="muted">{oursLabel}</span>
                  </>
                ) : null}
              </div>
              <div className="jb-gutter-head" />
              <div className="jb-col-head">
                Result <span className="muted">{file}</span>
              </div>
              <div className="jb-gutter-head" />
              <div className="jb-col-head">
                Theirs
                {theirsLabel ? (
                  <>
                    {" "}
                    <span className="muted">{theirsLabel}</span>
                  </>
                ) : null}
              </div>
            </div>

            {segments.map((segment, index) => {
              if (segment.kind === "context") {
                return (
                  <div key={`ctx-${index}`} className="jb-merge-row jb-context-row">
                    <pre className="jb-code">{segment.text}</pre>
                    <div className="jb-gutter" />
                    <pre className="jb-code">{segment.text}</pre>
                    <div className="jb-gutter" />
                    <pre className="jb-code">{segment.text}</pre>
                  </div>
                );
              }
              const st = states[segment.id] ?? {
                resolved: false,
                leftDone: false,
                rightDone: false,
                text: segment.base ?? "",
              };
              const lineCount = Math.max(
                1,
                segment.ours.split("\n").length,
                segment.theirs.split("\n").length,
                st.text.split("\n").length,
              );
              return (
                <div
                  key={`hunk-${segment.id}`}
                  className={`jb-merge-row ${st.resolved ? "jb-resolved-row" : "jb-conflict-row"}`}
                  aria-label={`Conflict ${segment.id + 1}`}
                >
                  <HighlightedCode
                    text={segment.ours}
                    reference={segment.base ?? segment.theirs}
                    highlight={highlight}
                    whitespace={whitespace}
                  />
                  <div className="jb-gutter">
                    {!st.leftDone && (
                      <>
                        <button
                          className="jb-gutter-btn"
                          disabled={busy}
                          title="Ignore Left"
                          aria-label={`Ignore Left for conflict ${segment.id + 1}`}
                          onClick={() => ignoreSide(segment, "left")}
                        >
                          ×
                        </button>
                        <button
                          className="jb-gutter-btn"
                          disabled={busy}
                          title="Accept Left"
                          aria-label={`Accept Left for conflict ${segment.id + 1}`}
                          onClick={() => acceptSide(segment, "left")}
                        >
                          »
                        </button>
                      </>
                    )}
                  </div>
                  <div className="jb-result-wrap">
                    <ResultBackdrop
                      text={st.text}
                      ours={segment.ours}
                      theirs={segment.theirs}
                      resolved={st.resolved}
                      highlight={highlight}
                      whitespace={whitespace}
                    />
                    <textarea
                      className="jb-result-input"
                      aria-label={`Result for conflict ${segment.id + 1}`}
                      value={st.text}
                      disabled={busy}
                      rows={Math.min(18, lineCount)}
                      onChange={(event) =>
                        setStates((prev) => ({
                          ...prev,
                          [segment.id]: {
                            resolved: true,
                            leftDone: true,
                            rightDone: true,
                            text: event.target.value,
                          },
                        }))
                      }
                    />
                  </div>
                  <div className="jb-gutter">
                    {!st.rightDone && (
                      <>
                        <button
                          className="jb-gutter-btn"
                          disabled={busy}
                          title="Accept Right"
                          aria-label={`Accept Right for conflict ${segment.id + 1}`}
                          onClick={() => acceptSide(segment, "right")}
                        >
                          «
                        </button>
                        <button
                          className="jb-gutter-btn"
                          disabled={busy}
                          title="Ignore Right"
                          aria-label={`Ignore Right for conflict ${segment.id + 1}`}
                          onClick={() => ignoreSide(segment, "right")}
                        >
                          ×
                        </button>
                      </>
                    )}
                  </div>
                  <HighlightedCode
                    text={segment.theirs}
                    reference={segment.base ?? segment.ours}
                    highlight={highlight}
                    whitespace={whitespace}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="toolbar conflict-footer">
        {conflictCount > 0 && (
          <div className="conflict-toolbar-actions">
            <button disabled={busy} onClick={() => void acceptAllAndApply("left")}>
              Accept Yours
            </button>
            <button disabled={busy} onClick={() => void acceptAllAndApply("right")}>
              Accept Theirs
            </button>
          </div>
        )}
        <span className="spacer" />
        <div className="conflict-toolbar-actions">
          <button className="primary-button" disabled={busy} onClick={() => void handleSave(true)}>
            Apply Changes
          </button>
          <button disabled={busy} onClick={() => void handleSave(false, true)}>
            Save and Close
          </button>
          <button aria-label={`Close conflict editor for ${file}`} onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>,
  );
}
