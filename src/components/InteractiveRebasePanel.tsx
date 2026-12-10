import { useEffect, useState } from "react";
import { recordAction } from "../activityLog";
import { api } from "../api";
import type { Outcome, RebaseAction, RebaseCommit, RebasePlanEntry } from "../types";

interface PlanItem {
  commit: RebaseCommit;
  action: RebaseAction;
  message: string;
}

interface Props {
  path: string;
  onto: string;
  onComplete: (outcome: Outcome) => void;
  onCancel: () => void;
}

const ACTIONS: [RebaseAction, string][] = [
  ["pick", "pick"],
  ["reword", "reword"],
  ["squash", "squash"],
  ["fixup", "fixup"],
  ["drop", "drop"],
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultMessage(commit: RebaseCommit): string {
  return commit.body ? `${commit.subject}\n\n${commit.body}` : commit.subject;
}

export function InteractiveRebasePanel({ path, onto, onComplete, onCancel }: Props) {
  const [state, setState] = useState<
    { status: "loading" } | { status: "error"; error: string } | { status: "loaded" }
  >({ status: "loading" });
  const [items, setItems] = useState<PlanItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let cancelled = false;
    api.listRebaseCommits(path, onto).then(
      (commits) => {
        if (cancelled) return;
        setItems(
          commits.map((commit) => ({
            commit,
            action: "pick",
            message: defaultMessage(commit),
          })),
        );
        setState({ status: "loaded" });
      },
      (err) => !cancelled && setState({ status: "error", error: errorMessage(err) }),
    );
    return () => {
      cancelled = true;
    };
  }, [path, onto]);

  const move = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= items.length) return;
    setItems((current) => {
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const updateItem = (index: number, patch: Partial<Pick<PlanItem, "action" | "message">>) => {
    setItems((current) => current.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  };

  const firstActive = items.find((item) => item.action !== "drop");
  const invalidFirst =
    firstActive !== undefined &&
    (firstActive.action === "squash" || firstActive.action === "fixup");

  const handleRun = async () => {
    setBusy(true);
    setError(undefined);
    const entries: RebasePlanEntry[] = items.map((item) => ({
      action: item.action,
      sha: item.commit.sha,
      message:
        item.action === "reword" || (item.action === "squash" && item.message.trim() !== "")
          ? item.message
          : null,
    }));
    try {
      const result = await api.runInteractiveRebase(path, onto, entries);
      recordAction(path, `Interactive rebase onto ${onto}`, result.outcome, result.commands);
      onComplete(result.outcome);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="interactive-rebase" aria-label={`Interactive rebase onto ${onto}`}>
      <div className="toolbar">
        <h3>
          Interactive rebase onto <code>{onto}</code>
        </h3>
        <span className="spacer" />
        <button disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button
          className="primary-button"
          disabled={busy || state.status !== "loaded" || items.length === 0 || invalidFirst}
          onClick={() => void handleRun()}
        >
          Run rebase
        </button>
      </div>

      {state.status === "loading" && <p className="muted">Loading commits…</p>}
      {state.status === "error" && <p className="error">{state.error}</p>}
      {error && <p className="error">{error}</p>}
      {invalidFirst && (
        <p className="outcome-skipped" role="alert">
          The first non-dropped commit cannot be squashed or fixed up.
        </p>
      )}
      {state.status === "loaded" && items.length === 0 && (
        <p className="muted">No commits to rebase onto {onto}.</p>
      )}
      {state.status === "loaded" && items.length > 0 && (
        <ol className="rebase-list">
          {items.map((item, index) => (
            <li
              key={item.commit.sha}
              className={item.action === "drop" ? "rebase-row rebase-dropped" : "rebase-row"}
            >
              <div className="toolbar">
                <select
                  aria-label={`Action for ${item.commit.shortSha}`}
                  value={item.action}
                  disabled={busy}
                  onChange={(event) =>
                    updateItem(index, { action: event.target.value as RebaseAction })
                  }
                >
                  {ACTIONS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
                <button
                  disabled={busy || index === 0}
                  aria-label={`Move ${item.commit.shortSha} up`}
                  onClick={() => move(index, -1)}
                >
                  ↑
                </button>
                <button
                  disabled={busy || index === items.length - 1}
                  aria-label={`Move ${item.commit.shortSha} down`}
                  onClick={() => move(index, 1)}
                >
                  ↓
                </button>
                <code>{item.commit.shortSha}</code>
                <span>{item.commit.subject}</span>
                <span className="muted">{item.commit.author}</span>
              </div>
              {(item.action === "reword" || item.action === "squash") && (
                <textarea
                  className="rebase-message"
                  aria-label={`Commit message for ${item.commit.shortSha}`}
                  placeholder={
                    item.action === "squash"
                      ? "Optional combined commit message (leave blank to combine messages)…"
                      : "New commit message…"
                  }
                  rows={2}
                  value={item.message}
                  disabled={busy}
                  onChange={(event) => updateItem(index, { message: event.target.value })}
                />
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
