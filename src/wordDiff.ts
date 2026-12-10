export type WhitespaceMode = "none" | "trim" | "ignore";
export type HighlightMode = "words" | "lines";

export interface DiffSpan {
  text: string;
  changed: boolean;
}

const MAX_DIFF_TOKENS = 500;

function tokenize(text: string): string[] {
  return text.match(/\r?\n|[ \t]+|\w+|[^\s\w]+/g) ?? [];
}

function isIgnorableToken(
  token: string,
  index: number,
  tokens: string[],
  mode: WhitespaceMode,
): boolean {
  if (mode === "none") return false;
  if (!/^[ \t]+$/.test(token)) return false;
  if (mode === "ignore") return true;
  const atLineStart = index === 0 || /\n$/.test(tokens[index - 1]);
  const atLineEnd = index === tokens.length - 1 || /^\r?\n/.test(tokens[index + 1]);
  return atLineStart || atLineEnd;
}

export function diffWords(text: string, reference: string, whitespace: WhitespaceMode): DiffSpan[] {
  const aTokens = tokenize(text);
  const bTokens = tokenize(reference);
  const aIdx: number[] = [];
  const aVals: string[] = [];
  for (let i = 0; i < aTokens.length; i++) {
    if (!isIgnorableToken(aTokens[i], i, aTokens, whitespace)) {
      aIdx.push(i);
      aVals.push(aTokens[i]);
    }
  }
  const bVals: string[] = [];
  for (let i = 0; i < bTokens.length; i++) {
    if (!isIgnorableToken(bTokens[i], i, bTokens, whitespace)) {
      bVals.push(bTokens[i]);
    }
  }

  if (aVals.length > MAX_DIFF_TOKENS || bVals.length > MAX_DIFF_TOKENS) {
    return [{ text, changed: aVals.join("") !== bVals.join("") }];
  }

  const m = aVals.length;
  const n = bVals.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] =
        aVals[i] === bVals[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const matched = new Set<number>();
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aVals[i] === bVals[j]) {
      matched.add(aIdx[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }

  const spans: DiffSpan[] = [];
  for (let k = 0; k < aTokens.length; k++) {
    const ignorable = isIgnorableToken(aTokens[k], k, aTokens, whitespace);
    const changed = !ignorable && !matched.has(k);
    const prev = spans[spans.length - 1];
    if (prev && prev.changed === changed) {
      prev.text += aTokens[k];
    } else {
      spans.push({ text: aTokens[k], changed });
    }
  }
  return spans;
}

export type SideBySideRow =
  | { kind: "hunk"; header: string }
  | {
      kind: "context" | "removed" | "added" | "modified";
      leftLine: number | null;
      rightLine: number | null;
      leftText: string;
      rightText: string;
    };

export function parsePatchSideBySide(patch: string): SideBySideRow[] {
  const rows: SideBySideRow[] = [];
  const lines = patch.split("\n");
  let leftLine = 0;
  let rightLine = 0;
  let inHunk = false;
  let removed: { line: number; text: string }[] = [];
  let added: { line: number; text: string }[] = [];

  const flushChanges = () => {
    const pairs = Math.max(removed.length, added.length);
    for (let i = 0; i < pairs; i++) {
      const r = removed[i];
      const a = added[i];
      if (r && a) {
        rows.push({
          kind: "modified",
          leftLine: r.line,
          rightLine: a.line,
          leftText: r.text,
          rightText: a.text,
        });
      } else if (r) {
        rows.push({
          kind: "removed",
          leftLine: r.line,
          rightLine: null,
          leftText: r.text,
          rightText: "",
        });
      } else if (a) {
        rows.push({
          kind: "added",
          leftLine: null,
          rightLine: a.line,
          leftText: "",
          rightText: a.text,
        });
      }
    }
    removed = [];
    added = [];
  };

  for (const line of lines) {
    if (line.startsWith("@@ ")) {
      flushChanges();
      inHunk = true;
      const match = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      leftLine = match ? Number(match[1]) : 1;
      rightLine = match ? Number(match[2]) : 1;
      rows.push({ kind: "hunk", header: line });
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("-")) {
      removed.push({ line: leftLine++, text: line.slice(1) });
    } else if (line.startsWith("+")) {
      added.push({ line: rightLine++, text: line.slice(1) });
    } else if (line.startsWith(" ")) {
      flushChanges();
      const text = line.slice(1);
      rows.push({
        kind: "context",
        leftLine: leftLine++,
        rightLine: rightLine++,
        leftText: text,
        rightText: text,
      });
    } else if (line.startsWith("\\")) {
      flushChanges();
    }
  }
  flushChanges();
  return rows;
}
