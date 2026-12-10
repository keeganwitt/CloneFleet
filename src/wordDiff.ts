import { Change, presentableDiff } from "@codemirror/merge";

export type WhitespaceMode = "none" | "trim" | "ignore";
export type HighlightMode = "words" | "lines";

export interface DiffSpan {
  text: string;
  changed: boolean;
}

function normalizeWithMap(
  text: string,
  mode: WhitespaceMode,
): { normalized: string; indexMap: number[] } {
  if (mode === "none") {
    return {
      normalized: text,
      indexMap: Array.from({ length: text.length }, (_, i) => i),
    };
  }
  const indexMap: number[] = [];
  let normalized = "";
  if (mode === "ignore") {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === " " || ch === "\t") continue;
      normalized += ch;
      indexMap.push(i);
    }
    return { normalized, indexMap };
  }
  // mode === "trim": strip leading and trailing horizontal whitespace per line.
  let offset = 0;
  const lines = text.split(/(?<=\n)/);
  for (const line of lines) {
    const hasCrLf = line.endsWith("\r\n");
    const hasLf = !hasCrLf && line.endsWith("\n");
    const eolLen = hasCrLf ? 2 : hasLf ? 1 : 0;
    const body = line.slice(0, line.length - eolLen);
    let start = 0;
    while (start < body.length && (body[start] === " " || body[start] === "\t")) start++;
    let end = body.length;
    while (end > start && (body[end - 1] === " " || body[end - 1] === "\t")) end--;
    for (let i = start; i < end; i++) {
      normalized += body[i];
      indexMap.push(offset + i);
    }
    for (let i = body.length; i < line.length; i++) {
      normalized += line[i];
      indexMap.push(offset + i);
    }
    offset += line.length;
  }
  return { normalized, indexMap };
}

export function diffWithWhitespace(
  a: string,
  b: string,
  whitespace: WhitespaceMode,
): readonly Change[] {
  if (whitespace === "none") {
    return presentableDiff(a, b);
  }
  const na = normalizeWithMap(a, whitespace);
  const nb = normalizeWithMap(b, whitespace);
  const raw = presentableDiff(na.normalized, nb.normalized);
  const mapPos = (idx: number, map: number[], origLen: number) =>
    idx < map.length ? map[idx] : origLen;
  return raw.map(
    (c) =>
      new Change(
        mapPos(c.fromA, na.indexMap, a.length),
        mapPos(c.toA, na.indexMap, a.length),
        mapPos(c.fromB, nb.indexMap, b.length),
        mapPos(c.toB, nb.indexMap, b.length),
      ),
  );
}

export function diffWords(text: string, reference: string, whitespace: WhitespaceMode): DiffSpan[] {
  if (!text) return [];
  const changes = diffWithWhitespace(text, reference, whitespace);
  const spans: DiffSpan[] = [];
  let cursor = 0;
  for (const change of changes) {
    if (change.fromA > cursor) {
      spans.push({ text: text.slice(cursor, change.fromA), changed: false });
    }
    if (change.toA > change.fromA) {
      spans.push({ text: text.slice(change.fromA, change.toA), changed: true });
    }
    cursor = Math.max(cursor, change.toA);
  }
  if (cursor < text.length) {
    spans.push({ text: text.slice(cursor), changed: false });
  }
  return spans;
}

export function patchToBeforeAfter(patch: string): { before: string; after: string } {
  const beforeLines: string[] = [];
  const afterLines: string[] = [];
  let inHunk = false;
  let hunkCount = 0;

  for (const line of patch.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("@@ ")) {
      if (hunkCount > 0) {
        beforeLines.push("···");
        afterLines.push("···");
      }
      hunkCount++;
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("-")) {
      beforeLines.push(line.slice(1));
    } else if (line.startsWith("+")) {
      afterLines.push(line.slice(1));
    } else if (line.startsWith(" ")) {
      const text = line.slice(1);
      beforeLines.push(text);
      afterLines.push(text);
    }
  }
  return {
    before: beforeLines.join("\n"),
    after: afterLines.join("\n"),
  };
}
