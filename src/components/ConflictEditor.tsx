import { useEffect, useRef, useState, type ReactNode } from "react";
import { recordAction } from "../activityLog";
import { api } from "../api";
import type { ConflictFile, ConflictSegment, Outcome } from "../types";

type HunkResolution =
  | { state: "unresolved" }
  | { state: "ours" | "theirs" | "bothLR" | "bothRL" | "custom"; text: string };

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
  resolutions: Record<number, HunkResolution>,
): string {
  return segments
    .map((segment) => {
      if (segment.kind === "context") return segment.text;
      const res = resolutions[segment.id];
      if (!res || res.state === "unresolved") return unresolvedRaw(segment);
      return res.text;
    })
    .join("");
}

export function hasConflictMarkers(content: string): boolean {
  return /^(<{7}|={7}|>{7})/m.test(content);
}

function resolutionLabel(res: HunkResolution | undefined): string {
  switch (res?.state) {
    case "ours":
      return "Yours";
    case "theirs":
      return "Theirs";
    case "bothLR":
      return "Both (L+R)";
    case "bothRL":
      return "Both (R+L)";
    case "custom":
      return "Edited";
    default:
      return "Unresolved";
  }
}

export function ConflictEditor({ path, file, onResolved, onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [loaded, setLoaded] = useState<
    | { status: "loading" }
    | { status: "error"; error: string }
    | { status: "loaded"; data: ConflictFile }
  >({ status: "loading" });
  const [resolutions, setResolutions] = useState<Record<number, HunkResolution>>({});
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
        setResolutions({});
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
      aria-label={`Conflict editor for ${file}`}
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

  const unresolvedCount = conflicts.filter(
    (c) => !resolutions[c.id] || resolutions[c.id].state === "unresolved",
  ).length;

  const currentContent = fullMode ? fullText : assembleContent(segments, resolutions);

  const setHunk = (id: number, res: HunkResolution) => {
    setResolutions((prev) => ({ ...prev, [id]: res }));
  };

  const acceptAll = (side: "ours" | "theirs") => {
    const next: Record<number, HunkResolution> = {};
    for (const c of conflicts) {
      next[c.id] = { state: side, text: side === "ours" ? c.ours : c.theirs };
    }
    setResolutions(next);
    if (fullMode) {
      setFullText(assembleContent(segments, next));
    }
  };

  const resetAll = () => {
    setResolutions({});
    setFullText(loaded.data.raw);
  };

  const toggleFullMode = () => {
    if (!fullMode) {
      setFullText(assembleContent(segments, resolutions));
      setFullMode(true);
    } else {
      setFullMode(false);
    }
  };

  const handleSave = async (markResolved: boolean) => {
    if (markResolved && hasConflictMarkers(currentContent)) {
      const proceed = await api.confirmDestructive(
        `${file} still contains conflict markers (<<<<<<< / ======= / >>>>>>>).\n\nMark it as resolved anyway?`,
        "Mark resolved anyway",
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
      if (result.outcome.status === "succeeded" && markResolved) {
        onResolved();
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
        <code>{file}</code>
        <span
          className={unresolvedCount === 0 ? "outcome-succeeded" : "outcome-skipped"}
          role="status"
        >
          {conflictCount === 0
            ? "No conflict markers found"
            : unresolvedCount === 0
              ? "All conflicts resolved"
              : `${unresolvedCount} of ${conflictCount} conflict${conflictCount === 1 ? "" : "s"} remaining`}
        </span>
        <span className="spacer" />
        <div className="conflict-toolbar-actions">
          {conflictCount > 0 && (
            <>
              <button disabled={busy} onClick={() => acceptAll("ours")}>
                Accept all Yours &raquo;
              </button>
              <button disabled={busy} onClick={() => acceptAll("theirs")}>
                &laquo; Accept all Theirs
              </button>
              <button disabled={busy} onClick={resetAll}>
                Reset
              </button>
            </>
          )}
          <button disabled={busy} onClick={toggleFullMode}>
            {fullMode ? "3-way hunks" : "Full file"}
          </button>
          <button disabled={busy} onClick={() => void handleSave(false)}>
            Save
          </button>
          <button className="primary-button" disabled={busy} onClick={() => void handleSave(true)}>
            Apply &amp; mark resolved
          </button>
          <button aria-label={`Close conflict editor for ${file}`} onClick={onClose}>
            Close
          </button>
        </div>
      </div>

      {feedback && (
        <p className={`outcome-${feedback.status}`} role="status">
          {feedback.message}
        </p>
      )}

      <div className="conflict-body">
        {fullMode || conflictCount === 0 ? (
          <textarea
            className="conflict-full-editor"
            aria-label="Merged file content"
            value={currentContent}
            disabled={busy}
            onChange={(event) => {
              setFullMode(true);
              setFullText(event.target.value);
            }}
          />
        ) : (
          <div className="conflict-3way">
            <div className="conflict-3way-header">
              <div className="conflict-col-title conflict-ours-title">
                Yours
                {oursLabel ? (
                  <>
                    {" "}
                    (<code>{oursLabel}</code>)
                  </>
                ) : null}
              </div>
              <div className="conflict-col-title conflict-result-title">Result (editable)</div>
              <div className="conflict-col-title conflict-theirs-title">
                Theirs
                {theirsLabel ? (
                  <>
                    {" "}
                    (<code>{theirsLabel}</code>)
                  </>
                ) : null}
              </div>
            </div>

            {segments.map((segment, index) => {
              if (segment.kind === "context") {
                return (
                  <pre key={`ctx-${index}`} className="conflict-context">
                    {segment.text}
                  </pre>
                );
              }
              const res = resolutions[segment.id];
              const isResolved = res && res.state !== "unresolved";
              const resultText = isResolved ? res.text : "";
              return (
                <div
                  key={`hunk-${segment.id}`}
                  className={`conflict-hunk ${isResolved ? "conflict-hunk-resolved" : "conflict-hunk-unresolved"}`}
                  aria-label={`Conflict ${segment.id + 1}`}
                >
                  <div className="conflict-pane conflict-ours">
                    <div className="conflict-pane-bar">
                      <span className="muted">Yours</span>
                      <button
                        disabled={busy}
                        aria-label={`Accept Yours for conflict ${segment.id + 1}`}
                        onClick={() => setHunk(segment.id, { state: "ours", text: segment.ours })}
                      >
                        Accept &raquo;
                      </button>
                    </div>
                    <pre>{segment.ours || "(empty)"}</pre>
                  </div>

                  <div className="conflict-pane conflict-result">
                    <div className="conflict-pane-bar">
                      <span className={isResolved ? "outcome-succeeded" : "outcome-skipped"}>
                        #{segment.id + 1}: {resolutionLabel(res)}
                      </span>
                      <span className="change-actions">
                        <button
                          disabled={busy}
                          aria-label={`Accept Both (Yours then Theirs) for conflict ${segment.id + 1}`}
                          onClick={() =>
                            setHunk(segment.id, {
                              state: "bothLR",
                              text: segment.ours + segment.theirs,
                            })
                          }
                        >
                          Both (L+R)
                        </button>
                        <button
                          disabled={busy}
                          aria-label={`Accept Both (Theirs then Yours) for conflict ${segment.id + 1}`}
                          onClick={() =>
                            setHunk(segment.id, {
                              state: "bothRL",
                              text: segment.theirs + segment.ours,
                            })
                          }
                        >
                          Both (R+L)
                        </button>
                        {isResolved && (
                          <button
                            disabled={busy}
                            aria-label={`Reset conflict ${segment.id + 1}`}
                            onClick={() => setHunk(segment.id, { state: "unresolved" })}
                          >
                            Undo
                          </button>
                        )}
                      </span>
                    </div>
                    <textarea
                      aria-label={`Resolved text for conflict ${segment.id + 1}`}
                      placeholder="Choose Yours, Theirs, Both, or type a custom resolution…"
                      value={resultText}
                      disabled={busy}
                      rows={Math.max(
                        3,
                        Math.min(
                          14,
                          Math.max(
                            segment.ours.split("\n").length,
                            segment.theirs.split("\n").length,
                            resultText.split("\n").length,
                          ),
                        ),
                      )}
                      onChange={(event) =>
                        setHunk(segment.id, { state: "custom", text: event.target.value })
                      }
                    />
                  </div>

                  <div className="conflict-pane conflict-theirs">
                    <div className="conflict-pane-bar">
                      <button
                        disabled={busy}
                        aria-label={`Accept Theirs for conflict ${segment.id + 1}`}
                        onClick={() =>
                          setHunk(segment.id, { state: "theirs", text: segment.theirs })
                        }
                      >
                        &laquo; Accept
                      </button>
                      <span className="muted">Theirs</span>
                    </div>
                    <pre>{segment.theirs || "(empty)"}</pre>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>,
  );
}
