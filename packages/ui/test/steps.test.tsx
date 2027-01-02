import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "preact";
import { useState } from "preact/hooks";
import { afterEach, describe, expect, it } from "vitest";
import { useSteps, WorkThrough } from "../src/components/steps.js";
import { fingerprint } from "../src/drafts.js";
import { renderMarkdown } from "../src/markdown.js";
import { type Mine, parsePersonal, type Personal, startAgain, tickStep, workThrough } from "../src/personal.js";
import { showBoxes, stepsIn } from "../src/steps.js";
import { drawnText } from "../src/page-words.js";

// Working through a page: which items are steps, what the browser keeps of them, and the boxes.

const text = (p: Record<string, unknown>) => JSON.stringify({ v: 1, ...p });
const M1 = fingerprint("one text");
const M2 = fingerprint("another");
const NONE = parsePersonal(null);
const worked = (p: Personal) => [...p.worked];

describe("what's kept of a page being worked through", () => {
  it("is its id, a hash of its text, and the steps ticked; anything else there isn't read", () => {
    const ok = ["rb-a", M1, 1, [2, 0]];
    const p = parsePersonal(text({ worked: [ok, ["rb-b", "the page's text", 1, [1]], ["Not an id", M1, 1, []], ["rb-c", M1, "yes", []], ["rb-d", M1, 0, [1, 1, -1, 1.5, "2", 1000, null, "first, stop it"]], ["rb-e", M1, 0, "0"], "rb-f", null] }));
    expect(worked(p)).toEqual([
      ["rb-a", { mark: M1, on: true, done: [0, 2] }],
      ["rb-d", { mark: M1, on: false, done: [1] }],
      ["rb-e", { mark: M1, on: false, done: [] }],
    ]);
    expect(worked(parsePersonal(text({ worked: { "rb-a": M1 } })))).toEqual([]);
    // The text itself never reads as a mark.
    expect(M1).toMatch(/^8:[0-9a-f]+$/);
  });

  it("ticks and unticks, keeps the ticks when it's stopped, and nothing where there are none", () => {
    let p = workThrough("rb-a", M1, true)(NONE);
    p = tickStep("rb-a", M1, 0, true)(tickStep("rb-a", M1, 3, true)(p));
    expect(worked(p)).toEqual([["rb-a", { mark: M1, on: true, done: [0, 3] }]]);
    p = workThrough("rb-a", M1, false)(tickStep("rb-a", M1, 0, false)(p));
    expect(worked(p)).toEqual([["rb-a", { mark: M1, on: false, done: [3] }]]);
    expect(worked(startAgain("rb-a", M1)(p))).toEqual([["rb-a", { mark: M1, on: true, done: [] }]]);
    expect(worked(workThrough("rb-a", M1, false)(startAgain("rb-a", M1)(p)))).toEqual([]);
  });

  it("starts again for another text, whichever way it's touched first", () => {
    const p = tickStep("rb-a", M1, 3, true)(NONE);
    expect(worked(tickStep("rb-a", M2, 1, true)(p))).toEqual([["rb-a", { mark: M2, on: true, done: [1] }]]);
    expect(worked(workThrough("rb-a", M2, true)(p))).toEqual([["rb-a", { mark: M2, on: true, done: [] }]]);
    expect(worked(workThrough("rb-a", M2, false)(p))).toEqual([]);
  });

  it("holds 20 pages, the one longest untouched going first", () => {
    let p = NONE;
    for (let i = 0; i < 25; i++) p = tickStep(`rb-${i}`, M1, 0, true)(p);
    expect([p.worked.size, worked(p)[0]![0], worked(p).at(-1)![0]]).toEqual([20, "rb-24", "rb-5"]);
    expect(parsePersonal(text({ worked: Array.from({ length: 25 }, (_, i) => [`rb-${i}`, M1, 1, [0]]) })).worked.size).toBe(20);
  });
});

const RUNBOOK = "Before it.\n\n1. Stop the *worker*\n   - look at `the logs`\n   - [ ] tell the channel\n2. Drain it\n\n- [x] already ticked\n\n- [ ] loose\n\n- no step\n\n> 1. in a quote\n";
const LABELS = ["Stop the worker", "tell the channel", "Drain it", "already ticked", "loose", "in a quote"];

function drawn(md: string) {
  const root = document.createElement("div");
  root.className = "dw-prose";
  root.innerHTML = renderMarkdown(md, { pagePath: "knowledge/a.md", pageIds: new Map() });
  document.body.append(root);
  return root;
}

describe("the page's own box", () => {
  it("is out of sight while a step has one, whether or not its text is a paragraph", () => {
    // Which elements theme.css hides, by its own selectors: happy-dom lays nothing out (a real Chrome does: phone.e2e.test.ts).
    const css = readFileSync(join(import.meta.dirname, "../src/theme.css"), "utf8");
    const hides = /^(\.dw-prose li\[data-dw-step\] > \.dw-task, .*) \{ display: none; \}/m.exec(css)![1]!;
    for (const md of ["- [x] one\n- [ ] two\n", "- [x] one\n\n- [ ] two\n"]) {
      const root = drawn(md);
      showBoxes(stepsIn(root), new Set());
      expect(root.querySelectorAll(".dw-task")).toHaveLength(2);
      expect([...root.querySelectorAll(hides)]).toEqual([...root.querySelectorAll(".dw-task")]);
      // And they're the same steps, read again.
      expect(stepsIn(root)).toHaveLength(2);
      root.remove();
    }
  });
});

describe("the boxes", () => {
  const host = document.createElement("div");
  document.body.append(host);
  let root: HTMLElement;
  let mine: Mine;
  type Failed = (step: Element) => void;
  function Page({ content, was = NONE, at, onFailed }: { content: string; was?: Personal; at: { root: HTMLElement }; onFailed?: Failed }) {
    const [p, setP] = useState(was);
    mine = { ...p, change: (to) => setP(to) };
    return <WorkThrough steps={useSteps(at, { id: "rb-a", content }, mine, onFailed)} offered />;
  }
  const show = (content: string, was?: Personal, onFailed?: Failed) => {
    root = drawn(content);
    render(<Page content={content} was={was} at={{ root }} onFailed={onFailed} />, host);
  };
  afterEach(() => {
    render(null, host);
    root.remove();
  });
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const boxes = () => [...root.querySelectorAll<HTMLElement>(".dw-step")];
  const ticked = () => boxes().map((b) => b.getAttribute("aria-checked") === "true");
  const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name)!;
  const start = async (name = "Work through the steps") => {
    button(name).click();
    await settle();
  };

  it("are given to each item of a numbered list and each task, nested or not, and hold no text", async () => {
    show(RUNBOOK);
    const words = (li: Element) => [...li.childNodes].filter((n) => !["UL", "OL"].includes(n.nodeName)).map((n) => n.textContent).join("").trim();
    expect(stepsIn(root).map(words)).toEqual(LABELS);
    await settle();
    expect(boxes()).toEqual([]);
    const before = [root.textContent, drawnText(root).page.bare];
    await start();
    expect(boxes().map((b) => b.getAttribute("aria-label"))).toEqual(LABELS.map((_, i) => `Step ${i + 1} of 6`));
    // None ticked, whatever the page has: these ticks are the reader's own.
    expect(ticked()).toEqual([false, false, false, false, false, false]);
    expect([root.textContent, drawnText(root).page.bare]).toEqual(before);
    expect(document.activeElement).toBe(boxes()[0]);
    expect(host.textContent).toContain("0 of 6 steps done.");
  });

  it("tick and untick, one by one, and go with Stop, which keeps the ticks to carry on from", async () => {
    show(RUNBOOK);
    await settle();
    await start();
    for (const n of [0, 2]) {
      boxes()[n]!.click();
      await settle();
    }
    expect(ticked()).toEqual([true, false, true, false, false, false]);
    expect(host.textContent).toContain("2 of 6 steps done.");
    boxes()[2]!.click();
    await settle();
    expect([...mine.worked]).toEqual([["rb-a", { mark: fingerprint(RUNBOOK), on: true, done: [0] }]]);
    await start("Stop");
    expect(boxes()).toEqual([]);
    expect(root.querySelector("[data-dw-step]")).toBeNull();
    await start("Carry on: 1 of 6 steps done");
    expect(ticked()).toEqual([true, false, false, false, false, false]);
    // To the first one left.
    expect(document.activeElement).toBe(boxes()[1]);
    await start("Start again");
    expect(ticked()).toEqual([false, false, false, false, false, false]);
    for (let n = 0; n < 6; n++) {
      boxes()[n]!.click();
      await settle();
    }
    expect(host.textContent).toContain("All 6 steps done.");
  });

  it("start again where the page has changed, and say so until the next tick", async () => {
    const was = tickStep("rb-a", fingerprint(RUNBOOK), 1, true)(NONE);
    const now = RUNBOOK.replace("1. Stop the *worker*", "1. Page the owner\n1. Stop the *worker*");
    show(now, was);
    await settle();
    expect(ticked()).toEqual([false, false, false, false, false, false, false]);
    expect(host.textContent).toContain("This page has changed since you started, so its steps start again. 0 of 7 steps done.");
    // Nothing kept is lost until they begin.
    expect(mine.worked.get("rb-a")!.done).toEqual([1]);
    boxes()[0]!.click();
    await settle();
    expect(host.textContent).not.toContain("has changed");
    expect(ticked().filter(Boolean)).toHaveLength(1);
    render(null, host);
    root.remove();
    // Stopped before it changed: said as they start.
    show(now, workThrough("rb-a", fingerprint(RUNBOOK), false)(was));
    await settle();
    expect(boxes()).toEqual([]);
    await start();
    expect(host.textContent).toContain("This page has changed since you started");
    expect(ticked().some(Boolean)).toBe(false);
  });

  const failed = () => [...root.querySelectorAll<HTMLElement>(".dw-step-failed")];

  it("have \"Didn't work\" by them where a problem can be reported: said of that step, which it doesn't tick, and holding no text", async () => {
    const said: Element[] = [];
    show(RUNBOOK, undefined, (step) => said.push(step));
    await settle();
    expect(failed()).toEqual([]); // only once they're working through it
    const before = [root.textContent, drawnText(root).page.bare];
    await start();
    expect(failed().map((b) => b.getAttribute("aria-label"))).toEqual(LABELS.map((_, i) => `Step ${i + 1} didn't work`));
    expect([root.textContent, drawnText(root).page.bare]).toEqual(before);
    failed()[1]!.click();
    failed()[5]!.click();
    await settle();
    expect(said).toEqual([stepsIn(root)[1], stepsIn(root)[5]]);
    expect(ticked().some(Boolean)).toBe(false);
    // Each once, however often the boxes are drawn again.
    boxes()[0]!.click();
    await settle();
    expect(failed()).toHaveLength(6);
    await start("Stop");
    expect(failed()).toEqual([]);
    expect([root.textContent, root.innerHTML]).toEqual([before[0], drawn(RUNBOOK).innerHTML]);
    document.body.lastElementChild!.remove();
  });

  it("have none where one can't be, nor once it can't any more", async () => {
    show(RUNBOOK);
    await settle();
    await start();
    expect([boxes().length, failed().length]).toEqual([6, 0]);
    render(<Page content={RUNBOOK} at={{ root }} onFailed={() => {}} />, host);
    await settle();
    expect(failed()).toHaveLength(6);
    render(<Page content={RUNBOOK} at={{ root }} />, host);
    await settle();
    expect([boxes().length, failed().length]).toEqual([6, 0]);
  });

  it.each([
    ["a line", "1. Stop *it* now\n2. b\n", "Stop it now|"],
    ["a line with steps in it", "1. Stop it\n   1. first\n2. b\n", "Stop it|first"],
    ["a paragraph, before its code", "1. Run this:\n\n   ```\n   stop\n   ```\n\n   It says so.\n2. b\n", "Run this:|stop It says so."],
    ["a line, before its code", "1. Run this:\n   ```\n   stop\n   ```\n2. b\n", "Run this:|stop"],
    ["code alone", "1. ```\n   stop\n   ```\n2. b\n", "stop|"],
    ["a task", "- [ ] Tell them\n- [ ] b\n", "Tell them|"],
  ])("have it where the step's first words end: %s", (_, md, where) => {
    root = drawn(md);
    showBoxes(stepsIn(root), new Set(), true);
    // In the same line as them.
    if (root.querySelector("li > p")) expect(root.querySelector("li > p > .dw-step-failed")).toBeTruthy();
    root.querySelector(".dw-step-failed")!.append("|");
    expect(stepsIn(root)[0]!.textContent!.trim().replace(/\s+/g, " ").replace(/ ?\| ?/, "|")).toBe(where);
  });

  it("aren't offered on a page of one step, nor shown on one that has come to that", async () => {
    show("1. Only this\n", workThrough("rb-a", fingerprint("1. This\n2. That\n"), true)(NONE));
    await settle();
    expect([host.textContent, boxes().length]).toEqual(["", 0]);
  });
});
