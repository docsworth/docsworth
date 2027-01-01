import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { fingerprint } from "../drafts.js";
import { type Mine, startAgain, tickStep, workThrough } from "../personal.js";
import { showBoxes, stepOf, stepsIn } from "../steps.js";
import type { UiReadResponse } from "../types.js";

// Working through a page: its steps get a box each (../steps.ts), and this browser alone keeps which are ticked.
// The page, its file and everyone else's view of it stay as they are.

export interface Steps {
  /** How many the page has. */
  of: number;
  /** How many are ticked: this text's, kept from before or now. */
  done: number;
  on: boolean;
  /** The page has changed since some were ticked, so none is now. */
  changed: boolean;
  start: () => void;
  stop: () => void;
  again: () => void;
}

/**
 * The steps of `page` as it's drawn, and what's ticked of them; null where it has fewer than two, or this browser
 * keeps nothing. `onFailed`: a problem with one can be reported, so each says "Didn't work" beside its words.
 */
export function useSteps(drawn: { root: HTMLElement } | null, page: Pick<UiReadResponse, "id" | "content"> | null, mine: Mine | null, onFailed?: (step: Element) => void): Steps | null {
  const steps = useRef<Element[]>([]);
  const [of, setOf] = useState(0);
  const id = page?.id ?? "";
  const mark = page ? fingerprint(page.content) : "";
  const kept = mine?.worked.get(id);
  const fits = kept?.mark === mark;
  const on = kept?.on === true;
  const done = fits ? kept.done.filter((n) => n < of) : [];
  // Said until they begin again: started from a stop too, which keeps the new text's mark at once.
  const [changed, setChanged] = useState(false);
  const stale = kept !== undefined && !fits && kept.done.length > 0;
  useLayoutEffect(() => {
    steps.current = drawn ? stepsIn(drawn.root) : [];
    setOf(steps.current.length);
  }, [drawn]);
  const reported = onFailed !== undefined;
  useLayoutEffect(() => showBoxes(steps.current, on && steps.current.length > 1 ? new Set(done) : null, reported), [drawn, on, done.join(), reported]);
  const change = useRef(mine?.change);
  change.current = mine?.change;
  const failed = useRef(onFailed);
  failed.current = onFailed;
  useEffect(() => {
    if (!drawn) return;
    const onClick = (e: MouseEvent) => {
      const step = (e.target as Element | null)?.closest?.(".dw-step-failed")?.closest("li");
      if (step) return failed.current?.(step);
      const box = (e.target as Element | null)?.closest?.(".dw-step");
      const n = box ? stepOf(steps.current, box) : -1;
      if (n < 0) return;
      setChanged(false);
      change.current?.(tickStep(id, mark, n, box!.getAttribute("aria-checked") !== "true"));
    };
    drawn.root.addEventListener("click", onClick);
    return () => drawn.root.removeEventListener("click", onClick);
  }, [drawn, id, mark]);
  // To the first step not ticked, once its box is there: from More, and to carry on.
  const go = useRef(false);
  useEffect(() => {
    if (!go.current || !on) return;
    go.current = false;
    const box = steps.current.map((li) => li.querySelector<HTMLElement>(":scope > .dw-step")).find((b) => b?.getAttribute("aria-checked") === "false");
    for (let fold = box?.closest("details"); fold; fold = fold.parentElement!.closest("details")) fold.open = true;
    box?.focus({ preventScroll: true });
    box?.scrollIntoView({ block: "center" });
  });
  if (!mine || of < 2) return null;
  return {
    of,
    done: done.length,
    on,
    changed: changed || (on && stale),
    start: () => {
      setChanged(stale);
      go.current = true;
      mine.change(workThrough(id, mark, true));
    },
    stop: () => {
      setChanged(false);
      mine.change(workThrough(id, mark, false));
    },
    again: () => {
      setChanged(false);
      mine.change(startAgain(id, mark));
    },
  };
}

/** What starts it, by what it does now. */
export const stepsLabel = (s: Steps) => (s.done ? `Carry on: ${s.done} of ${s.of} steps done` : "Work through the steps");
const ONLY_HERE = "Tick off its steps as you go. Only this browser keeps them, and no one else sees them.";

/** Above the page's text: how far they are, or, where it's `offered`, what starts it. */
export function WorkThrough({ steps, offered }: { steps: Steps | null; offered: boolean }) {
  if (!steps || (!steps.on && !offered && !steps.done)) return null;
  if (!steps.on)
    return (
      <p class="dw-steps">
        <button type="button" class="secondary" title={ONLY_HERE} onClick={steps.start}>
          {stepsLabel(steps)}
        </button>
      </p>
    );
  return (
    <div class="dw-steps">
      <span role="status" title={ONLY_HERE}>
        {steps.changed && "This page has changed since you started, so its steps start again. "}
        {steps.done === steps.of ? `All ${steps.of} steps done.` : `${steps.done} of ${steps.of} steps done.`}
      </span>{" "}
      {steps.done > 0 && (
        <button type="button" class="secondary" onClick={steps.again}>
          Start again
        </button>
      )}{" "}
      <button type="button" class="secondary" onClick={steps.stop}>
        Stop
      </button>
    </div>
  );
}
