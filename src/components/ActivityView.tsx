import { useState } from "react";
import {
  clearLog,
  commandText,
  entryFailed,
  formatLog,
  markUndone,
  matchesLogSearch,
  recordAction,
  useActivityLog,
  type LogEntry,
} from "../activityLog";
import { api } from "../api";
import { basename } from "../format";

const MAX_SHOWN = 500;

interface Props {
  onRepoChanged?: (repo: string) => void;
}

export function ActivityView({ onRepoChanged }: Props = {}) {
  const entries = useActivityLog();
  const [search, setSearch] = useState("");
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [undoingId, setUndoingId] = useState<number>();
  const shown = entries.filter(
    (entry) => (!failuresOnly || entryFailed(entry)) && matchesLogSearch(entry, search),
  );

  const handleUndo = async (entry: LogEntry) => {
    if (!entry.undo || entry.undone || undoingId !== undefined) return;
    setUndoingId(entry.id);
    setNotice(undefined);
    try {
      const result = await api.undoAction(entry.repo, entry.undo);
      recordAction(entry.repo, `Undo: ${entry.label}`, result.outcome, result.commands);
      if (result.outcome.status === "succeeded") {
        markUndone(entry.id);
        onRepoChanged?.(entry.repo);
      } else {
        setNotice(`${basename(entry.repo)}: ${result.outcome.message}`);
      }
    } catch (error) {
      setNotice(
        `${basename(entry.repo)}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setUndoingId(undefined);
    }
  };

  const saveLog = async () => {
    try {
      if (await api.saveTextFile("clonefleet-activity.log", formatLog(shown))) {
        setNotice(`Saved ${shown.length} entr${shown.length === 1 ? "y" : "ies"}`);
      }
    } catch (error) {
      setNotice(String(error));
    }
  };

  return (
    <div className="cleanup">
      <div className="toolbar">
        <h2>Activity</h2>
        <button disabled={shown.length === 0} onClick={saveLog}>
          Save log…
        </button>
        <button className="link" disabled={entries.length === 0} onClick={clearLog}>
          Clear
        </button>
      </div>
      <p className="muted">
        Repository actions recorded during this session. Expand an entry to see its Git commands.
      </p>
      <div className="toolbar">
        <input
          type="search"
          aria-label="Search activity"
          placeholder="Search repository, command, or output"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <label>
          <input
            type="checkbox"
            checked={failuresOnly}
            onChange={(event) => setFailuresOnly(event.target.checked)}
          />
          Failures only
        </label>
        <span className="muted">
          {shown.length} of {entries.length}
        </span>
      </div>
      {notice && (
        <p className="muted" role="status">
          {notice}
        </p>
      )}
      {shown.length === 0 ? (
        <div className="empty muted">
          <p>
            {entries.length === 0
              ? "No actions logged this session."
              : "No entries match these filters."}
          </p>
          {entries.length > 0 && (
            <button
              className="link"
              onClick={() => {
                setSearch("");
                setFailuresOnly(false);
              }}
            >
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <ol className="activity-log" aria-label="Activity log">
          {shown.slice(0, MAX_SHOWN).map((entry) => (
            <li key={entry.id}>
              <details>
                <summary>
                  <span className="muted">{new Date(entry.timeMs).toLocaleTimeString()}</span>
                  <strong title={entry.repo}>{basename(entry.repo)}</strong>
                  <span>{entry.label}</span>
                  <span className={`outcome-${entry.status}`}>{entry.message}</span>
                  {entry.undo &&
                    (entry.undone ? (
                      <span className="muted activity-undo">Undone</span>
                    ) : (
                      <button
                        type="button"
                        className="link activity-undo"
                        disabled={undoingId !== undefined}
                        aria-label={`Undo ${entry.label} in ${basename(entry.repo)}`}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          void handleUndo(entry);
                        }}
                      >
                        {undoingId === entry.id ? "Undoing…" : "Undo"}
                      </button>
                    ))}
                </summary>
                {entry.commands.length === 0 ? (
                  <p className="muted">No git commands ran.</p>
                ) : (
                  <ol className="command-log">
                    {entry.commands.map((command, index) => (
                      <li key={index}>
                        <code>{commandText(command)}</code>
                        <span className="exit-code">exit {command.exitCode ?? "signal"}</span>
                        {command.stdout.trim() && <pre>{command.stdout.trim()}</pre>}
                        {command.stderr.trim() && (
                          <pre className="muted">{command.stderr.trim()}</pre>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
              </details>
            </li>
          ))}
        </ol>
      )}
      {shown.length > MAX_SHOWN && (
        <p className="muted">Showing the newest {MAX_SHOWN}; save the log to see everything.</p>
      )}
    </div>
  );
}
