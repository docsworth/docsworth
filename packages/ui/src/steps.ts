import { MAX_STEPS } from "./personal.js";

// A page's steps, as someone works through it: the items of its numbered lists and its tasks, nested ones
// too, each with a box of this app's own to tick. The box is a button with no text, labelled, and drawn by CSS,
// so the page's text, its copy and the words comments are on stay as they are. Whether the page has a task ticked
// isn't said here: these ticks are the reader's own (personal.ts), and no one else is told. Beside a step's words,
// for whoever can report a problem, is "Didn't work", made the same way: it opens the page's comment box on that step.

/** The steps drawn under `root`, in order. */
export function stepsIn(root: ParentNode): Element[] {
  return [...root.querySelectorAll("li")].filter((li) => li.parentElement?.localName === "ol" || li.querySelector(":scope > .dw-task, :scope > p > .dw-task")).slice(0, MAX_STEPS);
}

/** What a step holds in a block of its own, after the words that say what to do. */
const BLOCKS = "p, ul, ol, pre, blockquote, table, details, div, hr, h1, h2, h3, h4, h5, h6";

/** Puts `button` where the first words of `li` end: before its code, its table and the steps in it. */
function besideWords(li: Element, button: Element): void {
  const block = [...li.children].find((c) => c.matches(BLOCKS));
  if (block?.localName === "p") return block.append(button);
  // One that starts with its code has no words to be beside.
  const words = [...li.childNodes].slice(0, block && [...li.childNodes].indexOf(block)).some((n) => n.textContent!.trim());
  if (block && !words) block.after(button);
  else li.insertBefore(button, block ?? null);
}

/** Gives each of `steps` its box, those in `done` ticked, and "Didn't work" where it can be `reported`; or, for null, takes them away. */
export function showBoxes(steps: readonly Element[], done: ReadonlySet<number> | null, reported = false): void {
  for (const [i, li] of steps.entries()) {
    let box = li.querySelector(":scope > .dw-step");
    const failed = li.querySelector(":scope > .dw-step-failed, :scope > p > .dw-step-failed");
    if (!done || !reported) failed?.remove();
    if (!done) {
      box?.remove();
      li.removeAttribute("data-dw-step");
      continue;
    }
    if (!box) {
      box = li.ownerDocument.createElement("button");
      box.setAttribute("type", "button");
      box.setAttribute("role", "checkbox");
      box.className = "dw-step";
      box.setAttribute("aria-label", `Step ${i + 1} of ${steps.length}`);
      li.prepend(box);
    }
    box.setAttribute("aria-checked", String(done.has(i)));
    li.setAttribute("data-dw-step", done.has(i) ? "done" : "");
    if (failed || !reported) continue;
    const report = li.ownerDocument.createElement("button");
    report.setAttribute("type", "button");
    report.className = "dw-step-failed";
    report.setAttribute("aria-label", `Step ${i + 1} didn't work`);
    report.setAttribute("title", "Report a problem with this step");
    besideWords(li, report);
  }
}

/** Which of `steps` the box `at` is in; -1 for none. */
export const stepOf = (steps: readonly Element[], at: Element) => steps.findIndex((li) => li === at.parentElement);
