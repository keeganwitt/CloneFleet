import type { ItemOutcome } from "../types";

export interface CleanupIssue {
  repo: string;
  message: string;
}

interface Props {
  errors: CleanupIssue[];
  warnings?: CleanupIssue[];
  results?: ItemOutcome[];
  formatResult?: (result: ItemOutcome) => string;
  onDismissResults?: () => void;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function summarizeOutcomes(results: ItemOutcome[]): string {
  const succeeded = results.filter((r) => r.status === "succeeded").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const failed = results.filter((r) => r.status === "failed").length;
  return [
    succeeded ? `${succeeded} succeeded` : "",
    skipped ? `${skipped} skipped` : "",
    failed ? `${failed} failed` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function CleanupFeedback({
  errors,
  warnings = [],
  results = [],
  formatResult = (result) => result.message,
  onDismissResults,
}: Props) {
  const warningRepos = new Set(warnings.map((w) => w.repo)).size;
  const hasFailedResult = results.some((r) => r.status === "failed");

  return (
    <>
      {errors.length === 1 && (
        <div className="notice error cleanup-banner" role="alert">
          <span>
            <strong>{errors[0].repo}</strong> · {errors[0].message}
          </span>
        </div>
      )}
      {errors.length > 1 && (
        <details className="notice error cleanup-banner" role="alert">
          <summary>
            {plural(errors.length, "repository", "repositories")} couldn&apos;t be analyzed
          </summary>
          <ul className="cleanup-banner-list">
            {errors.map((issue, index) => (
              <li key={`${issue.repo}:${index}`}>
                <strong>{issue.repo}</strong> · {issue.message}
              </li>
            ))}
          </ul>
        </details>
      )}

      {warnings.length === 1 && (
        <div className="notice cleanup-banner outcome-skipped" role="status">
          <span>
            <strong>{warnings[0].repo}</strong> · {warnings[0].message}
          </span>
        </div>
      )}
      {warnings.length > 1 && (
        <details className="notice cleanup-banner outcome-skipped">
          <summary>
            {plural(warnings.length, "warning")} across{" "}
            {plural(warningRepos, "repository", "repositories")}
          </summary>
          <ul className="cleanup-banner-list">
            {warnings.map((issue, index) => (
              <li key={`${issue.repo}:${index}`}>
                <strong>{issue.repo}</strong> · {issue.message}
              </li>
            ))}
          </ul>
        </details>
      )}

      {results.length === 1 && (
        <div
          className={`notice cleanup-banner${hasFailedResult ? " error" : ""}`}
          role={hasFailedResult ? "alert" : "status"}
        >
          <span className={`outcome-${results[0].status}`}>{formatResult(results[0])}</span>
          {onDismissResults && (
            <button onClick={onDismissResults} aria-label="Close results">
              Close
            </button>
          )}
        </div>
      )}
      {results.length > 1 && (
        <div
          className={`notice cleanup-banner${hasFailedResult ? " error" : ""}`}
          role={hasFailedResult ? "alert" : "status"}
        >
          <details>
            <summary>{summarizeOutcomes(results)}</summary>
            <ul className="cleanup-banner-list">
              {results.map((result, index) => (
                <li key={`${result.item}:${index}`} className={`outcome-${result.status}`}>
                  {formatResult(result)}
                </li>
              ))}
            </ul>
          </details>
          {onDismissResults && (
            <button onClick={onDismissResults} aria-label="Close results">
              Close
            </button>
          )}
        </div>
      )}
    </>
  );
}
