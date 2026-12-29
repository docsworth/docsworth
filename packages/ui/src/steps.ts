import { MAX_STEPS } from "./personal.js";

// A page's steps, as someone works through it: the items of its numbered lists and its tasks, nested ones
// too, each with a box of this app's own to tick. The box is a button with no text, labelled, and drawn by CSS,
// so the page's text, its copy and the words comments are on stay as they are. Whether the page has a task ticked
// isn't said here: these ticks are the reader's own (personal.ts), and no one else is told.

/** The steps drawn under `root`, in order. */
export function stepsIn(root: ParentNode): Element[] {
  return [...root.querySelectorAll("li")].filter((li) => li.parentElement?.localName === "ol" || li.querySelector(":scope > .dw-task, :scope > p > .dw-task")).slice(0, MAX_STEPS);
}

/** Gives each of `steps` its box, those in `done` ticked; or, for null, takes the boxes away. */
export function showBoxes(steps: readonly Element[], done: ReadonlySet<number> | null): void {
  for (const [i, li] of steps.entries()) {
    let box = li.querySelector(":scope > .dw-step");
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
  }
}

/** Which of `steps` the box `at` is in; -1 for none. */
export const stepOf = (steps: readonly Element[], at: Element) => steps.findIndex((li) => li === at.parentElement);
