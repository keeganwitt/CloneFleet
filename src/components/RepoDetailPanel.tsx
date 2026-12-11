import { useCallback, useEffect, useState } from "react";
import { recordAction, summarizeItems } from "../activityLog";
import { api } from "../api";
import { categorizeBranch, describeBranch, formatAge, type BranchCategory } from "../cleanup";
import { basename } from "../format";
import type {
  ActionResult,
  BranchDiff,
  BranchInfo,
  BranchSettings,
  FileChange,
  FileDiff,
  InProgressOperation,
  OpenTarget,
  Outcome,
  RepoSummary,
  StashEntry,
  SubmoduleInfo,
  SubmoduleState,
  WebHost,
} from "../types";
import { webUrl } from "../remoteUrls";
import { useNow } from "../useNow";
import { ChangesPanel } from "./ChangesPanel";
import { ConflictEditor } from "./ConflictEditor";
import { DiffView, FileDiffList, SideBySideDiffModal, changeCounts } from "./DiffView";
import { InteractiveRebasePanel } from "./InteractiveRebasePanel";

export type DetailTab = "changes" | "stashes" | "branches" | "maintenance" | "mainBranches";

const TABS: [DetailTab, string][] = [
  ["changes", "Changes"],
  ["stashes", "Stashes"],
  ["branches", "Branches"],
  ["maintenance", "Maintenance"],
  ["mainBranches", "Main branches"],
];

const STALE_DAYS = 90;

type Loadable<T> =
  { status: "loading" } | { status: "error"; error: string } | { status: "loaded"; value: T };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function useLoad<T>(load: () => Promise<T>, deps: unknown[]): Loadable<T> {
  const [state, setState] = useState<Loadable<T>>({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    load().then(
      (value) => !cancelled && setState({ status: "loaded", value }),
      (error) => !cancelled && setState({ status: "error", error: errorMessage(error) }),
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return state;
}

interface Props {
  path: string;
  summary: RepoSummary | undefined;
  webHosts?: WebHost[];
  tab: DetailTab;
  branch?: string;
  onTabChange: (tab: DetailTab) => void;
  onBranchChange: (branch: string | undefined) => void;
  onClose: () => void;
  onSettingsSaved: () => void;
}

export function RepoDetailPanel(props: Props) {
  const name = basename(props.path);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector("dialog[open]")) props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props]);

  return (
    <aside className="detail-panel" role="dialog" aria-label={`Details for ${name}`}>
      <div className="toolbar">
        <h2 title={props.path}>{name}</h2>
        <button onClick={props.onClose} aria-label="Close details">
          Close
        </button>
      </div>
      <OpenButtons path={props.path} webHosts={props.webHosts ?? []} />
      {props.summary?.operation && (
        <OperationBanner
          path={props.path}
          operation={props.summary.operation}
          onChanged={props.onSettingsSaved}
        />
      )}
      <div className="tabs" role="tablist">
        {TABS.map(([tab, label]) => (
          <button
            key={tab}
            role="tab"
            aria-selected={props.tab === tab}
            className={props.tab === tab ? "tab active" : "tab"}
            onClick={() => props.onTabChange(tab)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="detail-body" role="tabpanel">
        {props.tab === "changes" && (
          <ChangesTab path={props.path} summary={props.summary} onChanged={props.onSettingsSaved} />
        )}
        {props.tab === "stashes" && (
          <StashesTab path={props.path} summary={props.summary} onChanged={props.onSettingsSaved} />
        )}
        {props.tab === "branches" && (
          <BranchesTab
            path={props.path}
            summary={props.summary}
            branch={props.branch}
            onBranchChange={props.onBranchChange}
            onChanged={props.onSettingsSaved}
            onOpenChanges={() => props.onTabChange("changes")}
          />
        )}
        {props.tab === "maintenance" && (
          <MaintenanceTab path={props.path} onChanged={props.onSettingsSaved} />
        )}
        {props.tab === "mainBranches" && (
          <MainBranchesTab
            path={props.path}
            summary={props.summary}
            onSaved={props.onSettingsSaved}
          />
        )}
      </div>
    </aside>
  );
}

const OPERATION_LABELS: Record<InProgressOperation, string> = {
  rebase: "a rebase",
  merge: "a merge",
  cherryPick: "a cherry-pick",
  revert: "a revert",
  bisect: "a bisect",
};

function OperationBanner({
  path,
  operation,
  onChanged,
}: {
  path: string;
  operation: InProgressOperation;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const runOp = async (
    label: string,
    action: { type: "abortOperation" } | { type: "continueOperation" } | { type: "skipOperation" },
  ) => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.runAction(path, action);
      recordAction(path, label, result.outcome, result.commands);
      if (result.outcome.status === "failed") {
        setError(result.outcome.message);
      }
      onChanged();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  const handleAbort = async () => {
    const label = OPERATION_LABELS[operation];
    if (
      !(await api.confirmDestructive(
        `Abort ${label} in this repository?\n\nAny in-progress resolution will be discarded.`,
        `Abort ${operation}`,
      ))
    ) {
      return;
    }
    await runOp("Abort operation", { type: "abortOperation" });
  };

  const canContinue = operation !== "bisect";
  const canSkip = operation === "rebase" || operation === "cherryPick" || operation === "revert";

  return (
    <div className="toolbar operation-banner" role="alert">
      <span className="outcome-skipped">
        Repository is in the middle of {OPERATION_LABELS[operation]}.
      </span>
      {canContinue && (
        <button
          className="primary-button"
          disabled={busy}
          onClick={() => void runOp("Continue operation", { type: "continueOperation" })}
        >
          Continue {operation}
        </button>
      )}
      {canSkip && (
        <button
          disabled={busy}
          onClick={() => void runOp("Skip commit", { type: "skipOperation" })}
        >
          Skip
        </button>
      )}
      <button disabled={busy} onClick={() => void handleAbort()}>
        Abort {operation}
      </button>
      {error && <span className="error">{error}</span>}
    </div>
  );
}

const OPEN_TARGETS: [OpenTarget, string][] = [
  ["fileManager", "Files"],
  ["terminal", "Terminal"],
  ["editor", "Editor"],
];

function OpenButtons({ path, webHosts }: { path: string; webHosts: WebHost[] }) {
  const remotes = useLoad(() => api.listRemotes(path), [path]);
  const [error, setError] = useState<string>();
  const primary =
    remotes.status === "loaded"
      ? (remotes.value.find((r) => r.name === "origin") ?? remotes.value[0])
      : undefined;
  const web = primary ? webUrl(primary.fetchUrl, webHosts) : null;
  const run = (open: () => Promise<void>) => {
    setError(undefined);
    open().catch((failure) => setError(errorMessage(failure)));
  };
  return (
    <>
      <div className="toolbar open-buttons" role="group" aria-label="Open in">
        <span className="muted">Open in</span>
        {OPEN_TARGETS.map(([target, label]) => (
          <button key={target} onClick={() => run(() => api.openRepo(path, target))}>
            {label}
          </button>
        ))}
        <button
          disabled={!web}
          title={web ?? "No remote with a web address"}
          onClick={() => web && run(() => api.openWeb(web))}
        >
          Web
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function ChangesTab({
  path,
  summary,
  onChanged,
}: {
  path: string;
  summary: RepoSummary | undefined;
  onChanged: () => void;
}) {
  const [selected, setSelected] = useState<FileChange>();
  const [changes, setChanges] = useState<FileChange[]>([]);
  const [refreshKey, setRefreshKey] = useState(0);
  const [message, setMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Outcome>();

  const stagedFiles = changes.filter((c) => c.staged);
  const hasStaged = stagedFiles.length > 0;
  const hasChanges = changes.length > 0;
  const canPush = Boolean(summary?.hasRemotes && summary?.branch);

  const handleChangesLoaded = useCallback((loaded: FileChange[]) => {
    setChanges(loaded);
    setSelected((current) => (current ? loaded.find((c) => c.path === current.path) : undefined));
  }, []);

  const runChangeAction = async (
    label: string,
    work: () => Promise<ActionResult>,
  ): Promise<Outcome | undefined> => {
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await work();
      recordAction(path, label, result.outcome, result.commands);
      setFeedback(result.outcome);
      setRefreshKey((k) => k + 1);
      onChanged();
      return result.outcome;
    } catch (error) {
      const failed: Outcome = { status: "failed", message: errorMessage(error) };
      setFeedback(failed);
      return failed;
    } finally {
      setBusy(false);
    }
  };

  const handleDiscard = async (change: FileChange) => {
    const prompt =
      change.kind === "untracked"
        ? `Move untracked ${change.path} to the Trash?`
        : `Discard all uncommitted changes to ${change.path}?\n\nThis restores the file to HEAD and cannot be undone.`;
    if (!(await api.confirmDestructive(prompt, "Discard"))) return;
    await runChangeAction("Discard changes", () => api.discardChanges(path, [change.path]));
  };

  const handleCommit = async (andPush: boolean) => {
    const trimmed = message.trim();
    if (!trimmed) return;
    if (andPush) {
      const branch = summary?.branch ?? "current branch";
      if (
        !(await api.confirmDestructive(`Commit and push ${branch} to its remote?`, "Commit & push"))
      ) {
        return;
      }
    }
    const outcome = await runChangeAction("Commit", () =>
      api.runAction(path, {
        type: "commit",
        message: trimmed,
        includeUntracked: !hasStaged && includeUntracked,
        stagedOnly: hasStaged,
      }),
    );
    if (outcome?.status === "succeeded") {
      setMessage("");
      if (andPush) {
        await runChangeAction("Push branch", () =>
          api.runAction(path, { type: "pushBranch", setUpstream: true }),
        );
      }
    }
  };

  const handlePush = async () => {
    const branch = summary?.branch ?? "current branch";
    const prompt = summary?.upstream
      ? `Push ${branch} to ${summary.upstream}?`
      : `Push ${branch} and set its upstream branch?`;
    if (!(await api.confirmDestructive(prompt, "Push"))) return;
    await runChangeAction("Push branch", () =>
      api.runAction(path, { type: "pushBranch", setUpstream: true }),
    );
  };

  return (
    <div className="changes-tab">
      <div className="toolbar">
        <button
          disabled={busy || !hasChanges}
          onClick={() => runChangeAction("Stage all", () => api.stageAll(path, true))}
        >
          Stage all
        </button>
        <button
          disabled={busy || !hasStaged}
          onClick={() =>
            runChangeAction("Unstage all", () =>
              api.unstageFiles(
                path,
                stagedFiles.map((f) => f.path),
              ),
            )
          }
        >
          Unstage all
        </button>
        <button
          disabled={busy || !hasChanges}
          onClick={() =>
            void runChangeAction("Stash", () =>
              api.runAction(path, { type: "stash", includeUntracked }),
            )
          }
        >
          Stash
        </button>
        {canPush && (
          <button disabled={busy} onClick={handlePush}>
            Push{summary?.ahead ? ` (${summary.ahead})` : ""}
          </button>
        )}
        {(summary?.ahead ?? 0) > 0 && (summary?.behind ?? 0) > 0 && (
          <>
            <button
              disabled={busy}
              onClick={() =>
                void runChangeAction("Pull (rebase)", () =>
                  api.runAction(path, { type: "pull", strategy: "rebase" }),
                )
              }
            >
              Pull (rebase)
            </button>
            <button
              disabled={busy}
              onClick={() =>
                void runChangeAction("Pull (merge)", () =>
                  api.runAction(path, { type: "pull", strategy: "merge" }),
                )
              }
            >
              Pull (merge)
            </button>
          </>
        )}
      </div>
      {hasChanges && (
        <form
          className="commit-form"
          onSubmit={(event) => {
            event.preventDefault();
            void handleCommit(false);
          }}
        >
          <input
            type="text"
            aria-label="Commit message"
            placeholder={
              hasStaged ? `Commit message (${stagedFiles.length} staged)…` : "Commit message…"
            }
            value={message}
            disabled={busy}
            onChange={(event) => setMessage(event.target.value)}
          />
          {!hasStaged && (
            <label>
              <input
                type="checkbox"
                checked={includeUntracked}
                disabled={busy}
                onChange={(event) => setIncludeUntracked(event.target.checked)}
              />
              Include untracked
            </label>
          )}
          <button type="submit" className="primary-button" disabled={busy || !message.trim()}>
            {hasStaged ? "Commit staged" : "Commit"}
          </button>
          {canPush && (
            <button
              type="button"
              disabled={busy || !message.trim()}
              onClick={() => void handleCommit(true)}
            >
              Commit &amp; push
            </button>
          )}
        </form>
      )}
      {feedback && (
        <p className={`outcome-${feedback.status}`} role="status">
          {feedback.message}
        </p>
      )}
      <div className="split">
        <ChangesPanel
          path={path}
          summary={summary}
          refreshKey={refreshKey}
          selected={selected}
          busy={busy}
          onSelect={setSelected}
          onStage={(change) =>
            void runChangeAction("Stage file", () => api.stageFiles(path, [change.path]))
          }
          onUnstage={(change) =>
            void runChangeAction("Unstage file", () => api.unstageFiles(path, [change.path]))
          }
          onDiscard={(change) => void handleDiscard(change)}
          onChangesLoaded={handleChangesLoaded}
        />
        {selected ? (
          <WorkingFileDiff
            key={`${selected.path}:${refreshKey}`}
            path={path}
            change={selected}
            summary={summary}
            onResolved={() => {
              setSelected(undefined);
              setRefreshKey((k) => k + 1);
              onChanged();
            }}
            onClose={() => setSelected(undefined)}
          />
        ) : (
          <p className="muted">Select a file to see its changes.</p>
        )}
      </div>
    </div>
  );
}

function WorkingFileDiff({
  path,
  change,
  summary,
  onResolved,
  onClose,
}: {
  path: string;
  change: FileChange;
  summary: RepoSummary | undefined;
  onResolved: () => void;
  onClose: () => void;
}) {
  const [sideBySide, setSideBySide] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const diff = useLoad<FileDiff>(
    () => api.workingFileDiff(path, change.path, change.kind === "untracked"),
    [path, change.path, change.kind, summary],
  );

  const acceptSide = async (side: "ours" | "theirs") => {
    setBusy(true);
    setError(undefined);
    try {
      const label = side === "ours" ? "Accept Yours" : "Accept Theirs";
      const result = await api.resolveConflictSide(path, change.path, side);
      recordAction(path, label, result.outcome, result.commands);
      if (result.outcome.status === "succeeded") {
        onResolved();
      } else {
        setError(result.outcome.message);
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  if (diff.status === "loading") return <p className="muted">Loading diff…</p>;
  if (diff.status === "error") return <p className="error">{diff.error}</p>;
  return (
    <div>
      <div className="toolbar diff-header">
        <code>{change.path}</code>
        <span className="muted">{changeCounts(diff.value)}</span>
        <span className="spacer" />
        {change.kind === "conflicted" && (
          <>
            <button disabled={busy} onClick={() => void acceptSide("ours")}>
              Accept Yours
            </button>
            <button disabled={busy} onClick={() => void acceptSide("theirs")}>
              Accept Theirs
            </button>
            <button className="primary-button" disabled={busy} onClick={() => setResolving(true)}>
              Resolve conflicts…
            </button>
          </>
        )}
        <button disabled={busy} onClick={() => setSideBySide(true)}>
          Side-by-side
        </button>
        <button aria-label={`Close diff for ${change.path}`} onClick={onClose}>
          Close
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <DiffView patch={diff.value.patch} truncated={diff.value.truncated} />
      {sideBySide && (
        <SideBySideDiffModal files={[diff.value]} onClose={() => setSideBySide(false)} />
      )}
      {resolving && (
        <ConflictEditor
          path={path}
          file={change.path}
          onResolved={() => {
            setResolving(false);
            onResolved();
          }}
          onClose={() => setResolving(false)}
        />
      )}
    </div>
  );
}

function StashesTab({
  path,
  summary,
  onChanged,
}: {
  path: string;
  summary: RepoSummary | undefined;
  onChanged: () => void;
}) {
  const now = useNow();
  const [refreshKey, setRefreshKey] = useState(0);
  const [selectedSha, setSelectedSha] = useState<string>();
  const [message, setMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(false);
  const [branchingSha, setBranchingSha] = useState<string>();
  const [branchName, setBranchName] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Outcome>();

  const stashes = useLoad<StashEntry[]>(() => api.listStashes(path), [path, refreshKey]);
  const hasDirtyChanges =
    (summary?.trackedChanges ?? 0) > 0 || (includeUntracked && (summary?.untracked ?? 0) > 0);

  const runStashAction = async (label: string, work: () => Promise<ActionResult>) => {
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await work();
      recordAction(path, label, result.outcome, result.commands);
      setFeedback(result.outcome);
      setRefreshKey((k) => k + 1);
      onChanged();
      return result.outcome;
    } catch (error) {
      const failed: Outcome = { status: "failed", message: errorMessage(error) };
      setFeedback(failed);
      return failed;
    } finally {
      setBusy(false);
    }
  };

  const handleStashPush = async () => {
    const outcome = await runStashAction("Stash", () =>
      api.runAction(path, {
        type: "stash",
        message: message.trim() || null,
        includeUntracked,
      }),
    );
    if (outcome?.status === "succeeded") {
      setMessage("");
    }
  };

  const handleDrop = async (stash: StashEntry) => {
    const prompt =
      `Drop stash@{${stash.index}} (${stash.message})?\n\n` +
      "Dropped stashes can only be recovered by SHA until git garbage-collects them.";
    if (!(await api.confirmDestructive(prompt, "Drop stash"))) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await api.dropStashes(path, [stash.sha]);
      const summaryOutcome = summarizeItems(result.items);
      recordAction(path, "Drop stash", summaryOutcome, result.commands, result.undo);
      setFeedback(result.items[0] ?? summaryOutcome);
      if (selectedSha === stash.sha) setSelectedSha(undefined);
      setRefreshKey((k) => k + 1);
      onChanged();
    } catch (error) {
      setFeedback({ status: "failed", message: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const handleCreateBranch = async (sha: string) => {
    const trimmed = branchName.trim();
    if (!trimmed) return;
    const outcome = await runStashAction("Create branch from stash", () =>
      api.stashBranch(path, sha, trimmed),
    );
    if (outcome?.status === "succeeded") {
      setBranchingSha(undefined);
      setBranchName("");
      if (selectedSha === sha) setSelectedSha(undefined);
    }
  };

  return (
    <div className="changes-tab">
      <form
        className="commit-form"
        onSubmit={(event) => {
          event.preventDefault();
          void handleStashPush();
        }}
      >
        <input
          type="text"
          aria-label="Stash message"
          placeholder="Stash message (optional)…"
          value={message}
          disabled={busy}
          onChange={(event) => setMessage(event.target.value)}
        />
        <label>
          <input
            type="checkbox"
            checked={includeUntracked}
            disabled={busy}
            onChange={(event) => setIncludeUntracked(event.target.checked)}
          />
          Include untracked
        </label>
        <button type="submit" className="primary-button" disabled={busy || !hasDirtyChanges}>
          Stash changes
        </button>
      </form>
      {feedback && (
        <p className={`outcome-${feedback.status}`} role="status">
          {feedback.message}
        </p>
      )}
      {stashes.status === "loading" && <p className="muted">Loading stashes…</p>}
      {stashes.status === "error" && <p className="error">{stashes.error}</p>}
      {stashes.status === "loaded" && stashes.value.length === 0 && (
        <p className="muted">No stashes.</p>
      )}
      {stashes.status === "loaded" && stashes.value.length > 0 && (
        <div className="split">
          <ul className="branch-list" aria-label="Stashes">
            {stashes.value.map((stash) => (
              <li key={stash.sha} className={selectedSha === stash.sha ? "selected" : undefined}>
                <button
                  className="file-button"
                  aria-pressed={selectedSha === stash.sha}
                  onClick={() => setSelectedSha(stash.sha)}
                >
                  <code>stash@{`{${stash.index}}`}</code> {stash.message}
                </button>
                <span className="muted">{formatAge(now, stash.createdUnix)}</span>
                <span className="change-actions">
                  <button
                    disabled={busy}
                    aria-label={`Apply stash ${stash.index}`}
                    onClick={() =>
                      void runStashAction("Apply stash", () =>
                        api.stashApply(path, stash.sha, false),
                      )
                    }
                  >
                    Apply
                  </button>
                  <button
                    disabled={busy}
                    aria-label={`Pop stash ${stash.index}`}
                    onClick={() =>
                      void runStashAction("Pop stash", () => api.stashApply(path, stash.sha, true))
                    }
                  >
                    Pop
                  </button>
                  <button
                    disabled={busy}
                    aria-label={`Branch from stash ${stash.index}`}
                    onClick={() => {
                      setBranchingSha(branchingSha === stash.sha ? undefined : stash.sha);
                      setBranchName("");
                    }}
                  >
                    Branch
                  </button>
                  <button
                    disabled={busy}
                    aria-label={`Drop stash ${stash.index}`}
                    onClick={() => void handleDrop(stash)}
                  >
                    Drop
                  </button>
                </span>
                {branchingSha === stash.sha && (
                  <form
                    className="commit-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleCreateBranch(stash.sha);
                    }}
                  >
                    <input
                      type="text"
                      aria-label="New branch name from stash"
                      placeholder="New branch name…"
                      value={branchName}
                      disabled={busy}
                      onChange={(event) => setBranchName(event.target.value)}
                    />
                    <button type="submit" disabled={busy || !branchName.trim()}>
                      Create branch
                    </button>
                  </form>
                )}
              </li>
            ))}
          </ul>
          {selectedSha && stashes.value.some((s) => s.sha === selectedSha) ? (
            <StashDiffView key={`${selectedSha}:${refreshKey}`} path={path} sha={selectedSha} />
          ) : (
            <p className="muted">Select a stash to see its changes.</p>
          )}
        </div>
      )}
    </div>
  );
}

function StashDiffView({ path, sha }: { path: string; sha: string }) {
  const diff = useLoad<FileDiff[]>(() => api.stashDiff(path, sha), [path, sha]);
  if (diff.status === "loading") return <p className="muted">Loading stash diff…</p>;
  if (diff.status === "error") return <p className="error">{diff.error}</p>;
  return (
    <div>
      <h4>
        {diff.value.length} file{diff.value.length === 1 ? "" : "s"} in stash
      </h4>
      <FileDiffList files={diff.value} />
    </div>
  );
}

interface BranchesTabProps {
  path: string;
  summary: RepoSummary | undefined;
  branch: string | undefined;
  onBranchChange: (branch: string | undefined) => void;
  onChanged: () => void;
  onOpenChanges: () => void;
}

function BranchesTab({
  path,
  summary,
  branch,
  onBranchChange,
  onChanged,
  onOpenChanges,
}: BranchesTabProps) {
  const now = useNow();
  const [refreshKey, setRefreshKey] = useState(0);
  const [newBranch, setNewBranch] = useState("");
  const [targetRef, setTargetRef] = useState("");
  const [compareBase, setCompareBase] = useState<string>("");
  const [interactiveOnto, setInteractiveOnto] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Outcome>();

  const report = useLoad(
    () => api.analyzeBranches(path, false),
    [path, summary?.mainBranches.join(), summary?.branch, refreshKey],
  );

  const runBranchAction = async (label: string, work: () => Promise<ActionResult>) => {
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await work();
      recordAction(path, label, result.outcome, result.commands, result.undo);
      setFeedback(result.outcome);
      setRefreshKey((k) => k + 1);
      onChanged();
      return result.outcome;
    } catch (error) {
      const failed: Outcome = { status: "failed", message: errorMessage(error) };
      setFeedback(failed);
      return failed;
    } finally {
      setBusy(false);
    }
  };

  if (report.status === "loading") return <p className="muted">Analyzing branches…</p>;
  if (report.status === "error") return <p className="error">{report.error}</p>;

  const entries: [BranchInfo, BranchCategory][] = report.value.branches.map((b) => [
    b,
    categorizeBranch(b, now, STALE_DAYS),
  ]);

  const refOptions = Array.from(
    new Set([...report.value.bases, ...report.value.branches.map((b) => b.name)]),
  );
  const activeTarget =
    targetRef && refOptions.includes(targetRef) ? targetRef : (refOptions[0] ?? "");
  const selectedInfo = report.value.branches.find((b) => b.name === branch);

  const handleCreate = async () => {
    const trimmed = newBranch.trim();
    if (!trimmed) return;
    const outcome = await runBranchAction("Create branch", () =>
      api.runAction(path, { type: "createBranch", name: trimmed }),
    );
    if (outcome?.status === "succeeded") {
      setNewBranch("");
    }
  };

  const handleDelete = async (info: BranchInfo) => {
    const unmerged = !info.merged;
    const prompt = unmerged
      ? `Delete unmerged branch ${info.name}?\n\nIts commits are not in a main branch and can only be recovered by SHA until git garbage-collects them.`
      : `Delete branch ${info.name}?`;
    if (!(await api.confirmDestructive(prompt, "Delete branch"))) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await api.deleteBranches(path, [info.name], unmerged);
      const summaryOutcome = summarizeItems(result.items);
      recordAction(path, "Delete branch", summaryOutcome, result.commands, result.undo);
      setFeedback(result.items[0] ?? summaryOutcome);
      if (branch === info.name) onBranchChange(undefined);
      setRefreshKey((k) => k + 1);
      onChanged();
    } catch (error) {
      setFeedback({ status: "failed", message: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="changes-tab">
      <div className="toolbar">
        <form
          className="commit-form"
          onSubmit={(event) => {
            event.preventDefault();
            void handleCreate();
          }}
        >
          <input
            type="text"
            aria-label="New branch name"
            placeholder="New branch name…"
            value={newBranch}
            disabled={busy}
            onChange={(event) => setNewBranch(event.target.value)}
          />
          <button type="submit" disabled={busy || !newBranch.trim()}>
            Create branch
          </button>
        </form>
        {refOptions.length > 0 && summary?.branch && (
          <div className="toolbar">
            <label>
              Update <code>{summary.branch}</code> from{" "}
              <select
                aria-label="Rebase or merge target"
                value={activeTarget}
                disabled={busy}
                onChange={(event) => setTargetRef(event.target.value)}
              >
                {refOptions.map((ref) => (
                  <option key={ref} value={ref}>
                    {ref}
                  </option>
                ))}
              </select>
            </label>
            <button
              disabled={busy || !activeTarget || activeTarget === summary.branch}
              onClick={() =>
                void runBranchAction("Rebase onto branch", () =>
                  api.runAction(path, {
                    type: "rebaseOnto",
                    target: activeTarget,
                    allowConflicts: true,
                  }),
                )
              }
            >
              Rebase
            </button>
            <button
              disabled={busy || !activeTarget || activeTarget === summary.branch}
              onClick={() =>
                void runBranchAction("Merge branch", () =>
                  api.runAction(path, {
                    type: "mergeBranch",
                    target: activeTarget,
                    allowConflicts: true,
                  }),
                )
              }
            >
              Merge
            </button>
            <button
              disabled={busy || !activeTarget || activeTarget === summary.branch}
              onClick={() => setInteractiveOnto(activeTarget)}
            >
              Interactive rebase…
            </button>
          </div>
        )}
      </div>
      {interactiveOnto && (
        <InteractiveRebasePanel
          path={path}
          onto={interactiveOnto}
          onCancel={() => setInteractiveOnto(undefined)}
          onComplete={(outcome) => {
            setInteractiveOnto(undefined);
            setFeedback(outcome);
            setRefreshKey((k) => k + 1);
            onChanged();
            if (outcome.status === "failed" && outcome.message.includes("conflicts")) {
              onOpenChanges();
            }
          }}
        />
      )}
      {feedback && (
        <p className={`outcome-${feedback.status}`} role="status">
          {feedback.message}
        </p>
      )}
      <div className="split">
        <ul className="branch-list" aria-label="Branches">
          {entries.map(([info, category]) => (
            <li key={info.name} className={branch === info.name ? "selected" : undefined}>
              <button
                className="file-button"
                aria-pressed={branch === info.name}
                onClick={() => {
                  setCompareBase("");
                  onBranchChange(info.name);
                }}
              >
                <code>{info.name}</code>
              </button>
              <span className={`category-${category}`}>{describeBranch(info, category)}</span>
              <span className="muted">{formatAge(now, info.lastCommitUnix)}</span>
              <span className="change-actions">
                {info.protection !== "current" && (
                  <button
                    disabled={busy}
                    aria-label={`Switch to ${info.name}`}
                    onClick={() =>
                      void runBranchAction("Switch branch", () =>
                        api.runAction(path, { type: "switchBranch", branch: info.name }),
                      )
                    }
                  >
                    Switch
                  </button>
                )}
                {!info.protection && (
                  <button
                    disabled={busy}
                    aria-label={`Delete ${info.name}`}
                    onClick={() => void handleDelete(info)}
                  >
                    Delete
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
        {branch ? (
          <BranchDiffView
            key={`${branch}:${compareBase}:${refreshKey}`}
            path={path}
            branch={branch}
            base={compareBase || undefined}
            baseOptions={refOptions.filter((r) => r !== branch)}
            onBaseChange={setCompareBase}
            onPush={
              summary?.hasRemotes
                ? () =>
                    void (async () => {
                      const prompt = `Push ${branch} to its remote (setting upstream if needed)?`;
                      if (!(await api.confirmDestructive(prompt, "Push branch"))) return;
                      await runBranchAction("Push branch", () =>
                        api.runAction(path, {
                          type: "pushBranch",
                          branch,
                          setUpstream: true,
                        }),
                      );
                    })()
                : undefined
            }
            onDelete={
              selectedInfo && !selectedInfo.protection
                ? () => void handleDelete(selectedInfo)
                : undefined
            }
            busy={busy}
            now={now}
          />
        ) : (
          <p className="muted">Select a branch to see its commits and changes.</p>
        )}
      </div>
    </div>
  );
}

function BranchDiffView({
  path,
  branch,
  base: requestedBase,
  baseOptions,
  onBaseChange,
  onPush,
  onDelete,
  busy,
  now,
}: {
  path: string;
  branch: string;
  base: string | undefined;
  baseOptions: string[];
  onBaseChange: (base: string) => void;
  onPush?: () => void;
  onDelete?: () => void;
  busy: boolean;
  now: number;
}) {
  const diff = useLoad<BranchDiff>(
    () => api.branchDiff(path, branch, requestedBase),
    [path, branch, requestedBase],
  );
  if (diff.status === "loading") return <p className="muted">Loading {branch}…</p>;
  if (diff.status === "error") return <p className="error">{diff.error}</p>;
  const { base, commits, commitsTruncated, files } = diff.value;
  return (
    <div>
      <div className="toolbar">
        <h3>
          <code>{branch}</code> compared with <code>{base}</code>
        </h3>
        {baseOptions.length > 0 && (
          <label>
            Base{" "}
            <select
              aria-label="Compare base"
              value={requestedBase ?? base}
              onChange={(event) => onBaseChange(event.target.value)}
            >
              {baseOptions.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </label>
        )}
        {onPush && (
          <button disabled={busy} onClick={onPush}>
            Push branch
          </button>
        )}
        {onDelete && (
          <button disabled={busy} onClick={onDelete}>
            Delete branch
          </button>
        )}
      </div>
      <h4>
        {commits.length === 0
          ? "No commits that aren't already on the base"
          : `${commits.length}${commitsTruncated ? "+" : ""} commit${commits.length === 1 ? "" : "s"} not on ${base}`}
      </h4>
      {commits.length > 0 && (
        <ul className="commit-list">
          {commits.map((commit) => {
            const line = (
              <>
                <code>{commit.sha.slice(0, 8)}</code> {commit.subject}{" "}
                <span className="muted">
                  {commit.author}, {formatAge(now, commit.dateUnix)}
                </span>
              </>
            );
            return (
              <li key={commit.sha}>
                {commit.body ? (
                  <details className="commit">
                    <summary title="Show the full commit message">{line}</summary>
                    <pre className="commit-body">{commit.body}</pre>
                  </details>
                ) : (
                  <div className="commit commit-no-body">{line}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <h4>
        {files.length} file{files.length === 1 ? "" : "s"} changed since it branched from {base}
      </h4>
      <FileDiffList files={files} />
    </div>
  );
}

const SUBMODULE_STATE_LABELS: Record<SubmoduleState, string> = {
  clean: "up to date",
  uninitialized: "uninitialized",
  outOfSync: "out of sync",
  conflict: "conflict",
};

function MaintenanceTab({ path, onChanged }: { path: string; onChanged: () => void }) {
  const [refreshKey, setRefreshKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Outcome>();

  const submodules = useLoad<SubmoduleInfo[]>(() => api.listSubmodules(path), [path, refreshKey]);

  const runMaintenance = async (
    label: string,
    action:
      | { type: "updateSubmodules" }
      | { type: "runGc"; aggressive?: boolean }
      | { type: "lfsPull" }
      | { type: "lfsPrune" },
  ) => {
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await api.runAction(path, action);
      recordAction(path, label, result.outcome, result.commands);
      setFeedback(result.outcome);
      setRefreshKey((k) => k + 1);
      onChanged();
    } catch (error) {
      setFeedback({ status: "failed", message: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="changes-tab">
      {feedback && (
        <p className={`outcome-${feedback.status}`} role="status">
          {feedback.message}
        </p>
      )}
      <section>
        <div className="toolbar">
          <h3>Submodules</h3>
          <button
            disabled={busy}
            onClick={() => void runMaintenance("Update submodules", { type: "updateSubmodules" })}
          >
            Update submodules
          </button>
        </div>
        {submodules.status === "loading" && <p className="muted">Checking submodules…</p>}
        {submodules.status === "error" && <p className="error">{submodules.error}</p>}
        {submodules.status === "loaded" && submodules.value.length === 0 && (
          <p className="muted">No submodules configured.</p>
        )}
        {submodules.status === "loaded" && submodules.value.length > 0 && (
          <ul className="branch-list" aria-label="Submodules">
            {submodules.value.map((sub) => (
              <li key={sub.path}>
                <code>{sub.path}</code>
                <code>{sub.sha.slice(0, 8)}</code>
                <span
                  className={
                    sub.state === "clean"
                      ? "outcome-succeeded"
                      : sub.state === "conflict"
                        ? "outcome-failed"
                        : "outcome-skipped"
                  }
                >
                  {SUBMODULE_STATE_LABELS[sub.state]}
                </span>
                {sub.describe && <span className="muted">{sub.describe}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h3>Garbage collection &amp; Git LFS</h3>
        <div className="toolbar">
          <button
            disabled={busy}
            onClick={() => void runMaintenance("Run git gc", { type: "runGc" })}
          >
            Run git gc
          </button>
          <button
            disabled={busy}
            onClick={() =>
              void runMaintenance("Run aggressive git gc", { type: "runGc", aggressive: true })
            }
          >
            Run aggressive gc
          </button>
          <button
            disabled={busy}
            onClick={() => void runMaintenance("Git LFS pull", { type: "lfsPull" })}
          >
            Git LFS pull
          </button>
          <button
            disabled={busy}
            onClick={() => void runMaintenance("Git LFS prune", { type: "lfsPrune" })}
          >
            Git LFS prune
          </button>
        </div>
      </section>
    </div>
  );
}

interface MainBranchesTabProps {
  path: string;
  summary: RepoSummary | undefined;
  onSaved: () => void;
}

function MainBranchesTab({ path, summary, onSaved }: MainBranchesTabProps) {
  const loaded = useLoad(
    () => Promise.all([api.getBranchSettings(path), api.listBranchNames(path)]),
    [path],
  );
  if (loaded.status === "loading") return <p className="muted">Loading branches…</p>;
  if (loaded.status === "error") return <p className="error">{loaded.error}</p>;
  const [settings, names] = loaded.value;
  return (
    <MainBranchesForm
      key={JSON.stringify(settings)}
      path={path}
      initial={settings}
      names={names}
      remoteDefault={summary && !summary.defaultOverridden ? summary.defaultBranch : null}
      onSaved={onSaved}
    />
  );
}

interface FormProps {
  path: string;
  initial: BranchSettings;
  names: string[];
  remoteDefault: string | null;
  onSaved: () => void;
}

function MainBranchesForm({ path, initial, names, remoteDefault, onSaved }: FormProps) {
  const [primary, setPrimary] = useState(initial.primary ?? "");
  const [additional, setAdditional] = useState<ReadonlySet<string>>(new Set(initial.additional));
  const [filter, setFilter] = useState("");
  const [status, setStatus] = useState<string>();
  const shown = names.filter(
    (n) => n !== primary && n.toLowerCase().includes(filter.toLowerCase()),
  );

  const save = async () => {
    const settings: BranchSettings = {
      primary: primary || null,
      additional: names.filter((n) => additional.has(n) && n !== primary),
    };
    try {
      await api.setBranchSettings(path, settings);
      setStatus("Saved");
      onSaved();
    } catch (error) {
      setStatus(errorMessage(error));
    }
  };

  return (
    <div className="main-branches">
      <p className="muted">
        The primary branch is used by Checkout default branch, Pull, and Rebase fork. All main
        branches are protected from deletion, and branches merged into any of them count as merged.
      </p>
      <label>
        Primary branch
        <select
          aria-label="Primary branch"
          value={primary}
          onChange={(e) => setPrimary(e.target.value)}
        >
          <option value="">Remote default{remoteDefault ? ` (${remoteDefault})` : ""}</option>
          {names.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
      <h4>Additional main branches</h4>
      <input
        type="search"
        aria-label="Filter branches"
        placeholder="Filter branches"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <ul className="branch-checklist">
        {shown.map((n) => (
          <li key={n}>
            <label>
              <input
                type="checkbox"
                checked={additional.has(n)}
                onChange={() =>
                  setAdditional((current) => {
                    const next = new Set(current);
                    if (!next.delete(n)) next.add(n);
                    return next;
                  })
                }
              />
              <code>{n}</code>
            </label>
          </li>
        ))}
      </ul>
      <div className="toolbar">
        <button onClick={save}>Save</button>
        <button
          className="link"
          onClick={() => {
            setPrimary("");
            setAdditional(new Set());
          }}
        >
          Reset to remote default
        </button>
        {status && (
          <span className="muted" role="status">
            {status}
          </span>
        )}
      </div>
    </div>
  );
}
