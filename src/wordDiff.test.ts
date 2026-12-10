import { describe, expect, it } from "vitest";
import { diffWords, patchToBeforeAfter, type WhitespaceMode } from "./wordDiff";

describe("wordDiff (CodeMirror presentableDiff)", () => {
  const modes: WhitespaceMode[] = ["none", "trim", "ignore"];

  it("always reconstructs the original text verbatim across edge cases", () => {
    const pairs: [string, string][] = [
      ["export const subject = 'Hi there';\n", "export const subject = 'Hello';\n"],
      ["  indented line  \r\nsecond\r\n", "indented line\r\nsecond\r\n"],
      ["emoji 🚀 café naïve", "emoji 🎉 cafe naive"],
      ["a   +   b\t=\tc", "a + b = c"],
      ["", "non-empty"],
      ["non-empty", ""],
    ];
    for (const mode of modes) {
      for (const [a, b] of pairs) {
        const spans = diffWords(a, b, mode);
        expect(spans.map((s) => s.text).join("")).toBe(a);
      }
    }
  });

  it("ignores whitespace according to the selected mode", () => {
    expect(diffWords("  hello  \n", "hello\n", "trim").some((s) => s.changed)).toBe(false);
    expect(diffWords("a   +   b", "a + b", "ignore").some((s) => s.changed)).toBe(false);
    expect(diffWords("a   +   b", "a + b", "none").some((s) => s.changed)).toBe(true);
  });

  it("extracts before and after documents from unified patches", () => {
    const patch = [
      "diff --git a/app.ts b/app.ts",
      "@@ -1,3 +1,3 @@",
      " top",
      "-old line",
      "+new line",
      " bottom",
    ].join("\n");
    expect(patchToBeforeAfter(patch)).toEqual({
      before: "top\nold line\nbottom",
      after: "top\nnew line\nbottom",
    });
  });
});
