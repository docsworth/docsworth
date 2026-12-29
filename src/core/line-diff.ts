import { diffLines } from "diff";

// Two texts, line by line, for the web app's changes and `docsworth stale --diff`.

/** Lines of unchanged text kept on each side of a change; longer runs fold to a marker. */
const CONTEXT = 3;
/** The most lines changed that are compared line by line: an unbounded diff of two different 1 MB versions held the tab for seconds. */
const MAX_EDIT = 1000;

export type Line = { kind: "add" | "del" | "same" | "fold"; text: string };

/** `lineDiff`, or past its limit the old text shown removed and the new added. */
export function diffBody(before: string, after: string): Line[] {
  return (
    lineDiff(before, after) ??
    folded([
      { value: before, removed: true, added: false },
      { value: after, added: true, removed: false },
    ])
  );
}

/** Two texts line by line, unchanged runs folded to CONTEXT lines either side of a change; null where over MAX_EDIT lines changed. */
export function lineDiff(before: string, after: string): Line[] | null {
  const parts = diffLines(before, after, { maxEditLength: MAX_EDIT });
  return parts ? folded(parts) : null;
}

function folded(parts: readonly { value: string; added: boolean; removed: boolean }[]): Line[] {
  const lines: Line[] = parts.filter((part) => part.value !== "").flatMap((part) =>
    part.value
      .replace(/\n$/, "")
      .split("\n")
      .map((text): Line => ({ kind: part.added ? "add" : part.removed ? "del" : "same", text })),
  );
  const out: Line[] = [];
  for (let i = 0; i < lines.length; ) {
    if (lines[i]!.kind !== "same") {
      out.push(lines[i++]!);
      continue;
    }
    let j = i;
    while (j < lines.length && lines[j]!.kind === "same") j++;
    const keepHead = i === 0 ? 0 : CONTEXT;
    const keepTail = j === lines.length ? 0 : CONTEXT;
    if (j - i > keepHead + keepTail + 1) {
      out.push(...lines.slice(i, i + keepHead), { kind: "fold", text: `${j - i - keepHead - keepTail} unchanged lines` }, ...lines.slice(j - keepTail, j));
    } else out.push(...lines.slice(i, j));
    i = j;
  }
  return out;
}
