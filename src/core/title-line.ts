// The page view's title line, read without backtracking: page text is untrusted, and a regex that
// backtracks on a run of spaces hangs every tab (or the server) that reads the page. Here in core
// so that the web app's page view (packages/ui/src/headings.ts) and the server's people search
// (`ui_search`, which names the heading a result matched in) split a page's title line the same way.

/** A line terminator to a regex's `.`: what an opening heading's text can't cross. */
export const isTerminator = (c: string | undefined) => c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029";
export const isBlank = (c: string | undefined) => c === " " || c === "\t";
/** JS `\s`. */
export const SPACE = /\s/;

/** Where the line that starts at `from` ends (its terminator), and how long its `\r?\n` is, if it ends in one. */
export function lineEnd(text: string, from: number): { end: number; eol: number | null } {
  let end = from;
  while (end < text.length && !isTerminator(text[end])) end++;
  if (end === text.length) return { end, eol: 0 };
  if (text[end] === "\n") return { end, eol: 1 };
  if (text[end] === "\r" && text[end + 1] === "\n") return { end, eol: 2 };
  return { end, eol: null };
}

/**
 * The heading's text between `#` (at `hash`) and the line's end (`end`), as a lazy `(.+?)` after
 * `#[ \t]+` reads it: it ends as early as the rest of the line may follow it, and `[ \t]+` gives
 * up a space only when nothing else is left to be the text. `earliest(min)` is the first point at
 * or after `min` from which the rest of the line may follow the text.
 */
export function atxText(text: string, hash: number, end: number, earliest: (min: number) => number): string | null {
  let run = hash + 1;
  while (run < end && isBlank(text[run])) run++;
  const spaces = run - hash - 1;
  if (spaces === 0) return null;
  // With every space taken, the text starts at `run`; with none left after them, one space is the text.
  if (run < end) return text.slice(run, earliest(run + 1));
  return spaces >= 2 ? text.slice(end - 1, end) : null;
}

/**
 * The line the page view drops: a first line `# <title>` (after any whitespace) whose text, less
 * a closing run of `#`, is the page's title. The same as `/^\s*#[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/`
 * with its first group trimmed and compared, in one pass. As it's written, or as it reads: a title
 * `DB_1` is `# DB\_1` where whatever wrote the page escapes Markdown.
 */
export function titleLine(content: string, title: string): string | null {
  let at = 0;
  while (at < content.length && SPACE.test(content[at]!)) at++;
  if (content[at] !== "#") return null;
  const { end, eol } = lineEnd(content, at + 1);
  if (eol === null) return null;
  // `[ \t]*#*[ \t]*` may end the line from `m` on, and from any point after it: none of its
  // suffixes needs more than it has.
  let m = end;
  while (m > at + 1 && isBlank(content[m - 1])) m--;
  while (m > at + 1 && content[m - 1] === "#") m--;
  while (m > at + 1 && isBlank(content[m - 1])) m--;
  const heading = atxText(content, at, end, (min) => Math.max(m, min));
  if (heading === null) return null;
  const same = heading.trim() === title.trim() || heading.trim().replace(ESCAPED, "$1") === title.trim();
  return same ? content.slice(0, end + eol) : null;
}
/** A backslash escape: before ASCII punctuation alone, as CommonMark reads one. */
const ESCAPED = /\\([!-/:-@[-`{-~])/g;
