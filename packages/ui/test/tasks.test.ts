import { describe, expect, it } from "vitest";
import { mayHoldTask, openTasks } from "../../../src/core/tasks.js";
import { headingIdFor } from "../src/search.js";
import { renderMarkdown } from "../src/markdown.js";
import { titleLine } from "../src/headings.js";

// The overview's open tasks are read in core (src/core/tasks.ts) and drawn as text here. Each must be
// a box the page view draws unticked, by the words after it, under the heading its link goes to.

const PAGE = "knowledge/runbooks/deploy-production.md";
const TITLE = "Deploy";
const words = (s: string) => s.match(/[\p{L}\p{N}_]+/gu) ?? [];

/** The unticked boxes of a page as the page view draws it: each one's words, and the id of the heading before it. */
function boxes(content: string): { words: string[]; heading: string | null }[] {
  const line = titleLine(content, TITLE);
  const div = document.createElement("div");
  div.innerHTML = renderMarkdown(line === null ? content : content.slice(line.length), { pagePath: PAGE, pageIds: new Map(), ...(line === null ? {} : { before: line }) });
  let heading: string | null = null;
  const found: { words: string[]; heading: string | null }[] = [];
  for (const el of div.querySelectorAll("h1,h2,h3,h4,h5,h6,input")) {
    if (el.tagName !== "INPUT") heading = el.tagName === "H1" ? null : el.id.replace(/^dw-h-/, "") || null;
    else if (!el.hasAttribute("checked")) {
      // What's after the box in its own paragraph: up to the first block in the item.
      let text = "";
      for (let n = el.nextSibling; n && !/^(UL|OL|P|PRE|BLOCKQUOTE|DIV|DETAILS|TABLE|H[1-6]|HR)$/.test(n.nodeName); n = n.nextSibling) if (n.nodeName !== "#comment") text += n.nodeName === "BR" ? " " : (n.textContent ?? "");
      found.push({ words: words(text), heading });
    }
  }
  return found;
}
/** The same of what core reads, its headings made ids as the overview makes them. */
const read = (content: string) => {
  const { tasks, headings, levels } = openTasks(content, TITLE);
  return tasks.map((t) => ({ words: words(t.text), heading: t.heading >= 0 && levels[t.heading]! >= 2 ? headingIdFor(headings.slice(0, t.heading + 1)) : null }));
};

/** Pieces of a page that make, hide, split or only look like a task. */
const BITS = [
  "- [ ] ", "- [x] ", "* [ ] ", "1. [ ] ", "+ [X] ", "- ", "  - [ ] ", "    - [ ] ", "[ ] ", "- [ ]", "- [  ] ", "- [\t] ", "- \\[ ] ", "- &#91; ] ", "- &lbrack; ] ", "- &LeftDoubleBracket; ", "- &#x5B; ] ", "- [&#32;] ", "- [&nbsp;] ", "- [<!-- x --> ] ", "- [ \n] ", "- [ ]\n  ", "- **[ ]** ", "- `[ ]` ",
  "a step", "**bold** words", "[link](b.md)", "![image](a.png)", "`code`", "~~gone~~", "https://example.com", "<b>raw</b>", "two\n  lines", "hard  \n  break", "|", "$x$",
  "\n", "\n", "\n\n", "\n\n", "\n  ", "\n\n  ", "\n    ",
  "\n## Next\n", "\n# Loud\n", "\n### Sub {#own}\n", "\n## Next\n", "\nSetext\n---\n", "- [ ] # heading in it\n", "> ", "\n> - [ ] ", "\n```\n", "\n~~~\n", "\n:::note\n", "\n:::\n", "\n<details>\n<summary>more</summary>\n\n", "\n\n</details>\n\n", "\n<div>\n", "\n| a | b |\n|---|---|\n", "\n[ ]: b.md\n", "\n[x]: b.md\n", "\n> [!NOTE]\n> ",
];
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

describe("open tasks, against the page view", () => {
  it("are its unticked boxes, in order, with their words and headings", async () => {
    const r = rng(20261223);
    let tasks = 0;
    let linked = 0;
    for (let i = 0; i < 4000; i++) {
      const content = (r() < 0.5 ? `# ${TITLE}\n\n` : "") + Array.from({ length: 3 + Math.floor(r() * 14) }, () => BITS[Math.floor(r() * BITS.length)]).join("");
      const got = read(content);
      expect(got, JSON.stringify(content)).toEqual(boxes(content));
      if (got.length) expect(mayHoldTask(content), JSON.stringify(content)).toBe(true);
      tasks += got.length;
      linked += got.filter((t) => t.heading !== null).length;
      // happy-dom keeps every queried tree until the task ends.
      if (i % 100 === 0) await new Promise((done) => setImmediate(done));
    }
    expect(tasks).toBeGreaterThan(1500);
    expect(linked).toBeGreaterThan(300);
  }, 60_000);
});
