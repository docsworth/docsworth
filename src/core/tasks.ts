// A page's open tasks: the unticked boxes the page view draws, read off the same tree
// (`parseGfm`), so one in a code block isn't a task and one in a collapsed section is.

import { parseDate } from "./duration.js";
import { isOpenTask } from "./gfm-blocks.js";
import { parseGfm } from "./gfm.js";
import { headingText, shownText } from "./search.js";
import { titleLine } from "./title-line.js";

/** A task's text past this is cut: a list shows what to do, and the page has the rest. */
export const MAX_TASK_TEXT = 300;

export interface OpenTask {
  /** The item's own first paragraph, as a reader sees it (plainText's rules). Empty when it shows nothing. */
  text: string;
  /** The heading it's under, by place in `headings`; -1 before the first. */
  heading: number;
  /** The day it says it's for, YYYY-MM-DD, where it says one (`dueIn`). */
  due?: string;
}

/**
 * The day a task's text says it's for: `by 2026-11-12` or `due 2026-11-12`, and no other way of writing one, since a guess would
 * call a task late that isn't. Of several, the last: it may have been put off.
 */
function dueIn(text: string): string | undefined {
  return [...text.matchAll(/\b(?:by|due) (\d{4}-\d{2}-\d{2})(?![\w-])/gi)]
    .map((m) => m[1]!)
    .filter(parseDate)
    .sort()
    .at(-1);
}

/** `text` in at most `max` UTF-16 units, an ellipsis at the end of a cut one, no surrogate pair split. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\ud800-\udbff]/.test(text[max - 2]!) ? max - 2 : max - 1;
  return `${text.slice(0, end).trimEnd()}…`;
}

interface PageTasks {
  /** Every heading's text, in the page's order (`headingText`), and its level. */
  headings: string[];
  levels: number[];
  tasks: OpenTask[];
}

function tasksIn(markdown: string): PageTasks {
  const headings: string[] = [];
  const levels: number[] = [];
  const tasks: OpenTask[] = [];
  const walker = parseGfm(markdown).walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (!e.entering) continue;
    if (e.node.type === "heading") {
      headings.push(headingText(e.node));
      levels.push(e.node.level);
    }
    if (!isOpenTask(e.node)) continue;
    // The box is its paragraph's first child, so the paragraph is what the task says. A task
    // nested under it is an item of its own.
    const paragraph = e.node.parent!.walker();
    let text = "";
    for (let p = paragraph.next(); p; p = paragraph.next()) if (p.entering) text += shownText(p.node, paragraph);
    text = text.replace(/\s+/g, " ").trim();
    const due = dueIn(text);
    tasks.push({ text: cut(text, MAX_TASK_TEXT), heading: headings.length - 1, ...(due ? { due } : {}) });
  }
  return { headings, levels, tasks };
}

/**
 * The open tasks of a page whose text is `content`, in its order, with the text of every heading.
 * The title line is split off and parsed apart, its heading counted first, as the page view does
 * (search.ts, `pageSections`).
 */
export function openTasks(content: string, title: string): PageTasks {
  const line = titleLine(content, title);
  if (line === null) return tasksIn(content);
  const before = tasksIn(line);
  const rest = tasksIn(content.slice(line.length));
  const by = before.headings.length;
  return {
    headings: [...before.headings, ...rest.headings],
    levels: [...before.levels, ...rest.levels],
    tasks: rest.tasks.map((t) => (t.heading < 0 ? t : { ...t, heading: t.heading + by })),
  };
}

/**
 * Whether `markdown` could hold an open task: false only where it can't, by a look that costs a
 * thousandth of the parse. A box needs a `[` and then a space, each as itself or as a character reference.
 */
export const mayHoldTask = (markdown: string): boolean => /\[[ &]|&(?:#0*91|#x0*5b|lsqb|lbrack);/i.test(markdown);
