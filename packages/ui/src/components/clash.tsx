import type { Node } from "commonmark";
import type { ComponentType } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { linesOf as linesAt, pageTree } from "../blocks.js";
import { isFieldKey, labelFor } from "../fields.js";
import { type Clash, type Field, type Form, isClash, type Part, type Take, takesFor } from "../join.js";
import type { HistorySide } from "../types.js";
import { wordsFor } from "./details.js";
import { Dialog } from "./dialog.js";
import type { ChangeView } from "./diff.js";
import type { EditedPage } from "./edit.js";

// The page changed while someone was editing it (../join.ts): what each made of the same place, for them to
// choose, and what changed on the page itself. All of it is text the server gave this person as the page's, or
// they typed, drawn as text.

/** What's to be chosen: the page's text in parts, and the fields both changed, as each has them. */
export interface Choices {
  parts: readonly Part[];
  fields: readonly Field[];
  mine: Form;
  now: Form;
}
export interface Chosen {
  takes: Take[];
  fields: Partial<Record<Field, "now" | "mine">>;
}

const FIELD_NAME: Record<string, string> = { title: "Title", type: "Type", status: "Status", review_every: "Review every", description: "Description", source_of_truth: "Where its truth lives", path: "Path" };
/** A field as a person reads its name: one of the page's own, or of its collection's. */
export const fieldName = (f: Field): string => (isFieldKey(f) ? labelFor(f) : FIELD_NAME[f]!);

/** The heading each clash is under in the page now, or null for none. */
function headings(parts: readonly Part[]): (string | null)[] {
  const now = parts.map((p) => (isClash(p) ? p.now : p.lines));
  const all: { line: number; text: string }[] = [];
  const walker = pageTree(now.flat().join("\n")).walker();
  for (let e = walker.next(); e; e = walker.next())
    if (e.entering && e.node.type === "heading") all.push({ line: linesAt(e.node)?.[0] ?? 0, text: wordsOf(e.node) });
  let next = 1; // the line after the parts so far
  return parts.flatMap((p, i) => {
    const line = next;
    next += now[i]!.length;
    return isClash(p) ? [all.filter((h) => h.line < Math.max(next, line + 1)).at(-1)?.text ?? null] : [];
  });
}
function wordsOf(heading: Node): string {
  let words = "";
  const walker = heading.walker();
  for (let e = walker.next(); e; e = walker.next()) if (e.entering) words += e.node.type === "text" || e.node.type === "code" ? e.node.literal : e.node.type === "softbreak" ? " " : "";
  return words;
}

const SAYS: Record<Take, string> = { now: "On the page now", mine: "Yours", both: "Both, the page's first" };

/** One side's lines, or that it has none. */
const Side = ({ lines }: { lines: readonly string[] }) =>
  lines.length ? <pre>{lines.join("\n")}</pre> : <p class="dw-muted">Nothing: it's taken out.</p>;

function ClashBox({ clash, n, of, under }: { clash: Clash; n: number; of: number; under: string | null }) {
  const takes = takesFor(clash);
  const radio = (take: Take) => <input type="radio" name={`clash-${n}`} value={take} required />;
  return (
    <fieldset class="dw-clash">
      <legend>
        {of > 1 && `${n + 1} of ${of} · `}
        {under === null ? "At the top of the text" : `Under “${under}”`}
      </legend>
      <label>
        <span>
          {radio("now")} {SAYS.now}
        </span>
        <Side lines={clash.now} />
      </label>
      {takes.includes("mine") ? (
        <label>
          <span>
            {radio("mine")} {SAYS.mine}
          </span>
          <Side lines={clash.mine} />
        </label>
      ) : (
        <div>
          <span>{SAYS.mine}</span>
          <Side lines={clash.mine} />
          <p class="dw-hint">
            {takes.includes("both") ? "The page's own has to stay: it links to a page you can't see. " : "This can't be put in: part of it links to a page you can't see. "}
            Yours is here to copy.
          </p>
        </div>
      )}
      {takes.includes("both") && (
        <label class="dw-clash-both">
          <span>
            {radio("both")} {SAYS.both}
          </span>
        </label>
      )}
    </fieldset>
  );
}

/** Both sides of every clash, one choice for each. Closed without them, nothing has changed. */
export function ClashDialog({ choices, save, onChosen, onClosed }: { choices: Choices; /** What the button that saves says. */ save: string; onChosen: (chosen: Chosen) => void; onClosed: () => void }) {
  const { fields, mine, now } = choices;
  const [{ clashes, under }] = useState(() => ({ clashes: choices.parts.filter(isClash), under: headings(choices.parts) }));
  const places = clashes.length + fields.length;
  // The dialog closes itself, so the focus goes back to what had it; then what was chosen is told.
  const chosen = useRef<Chosen | null>(null);
  return (
    <Dialog label="The page changed while you were editing it" class="dw-clashes" onClosed={() => (chosen.current ? onChosen(chosen.current) : onClosed())}>
      <h2>The page changed while you were editing it</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const got = new FormData(e.currentTarget);
          chosen.current = {
            takes: clashes.map((_, n) => got.get(`clash-${n}`) as Take),
            fields: Object.fromEntries(fields.map((f) => [f, got.get(`field-${f}`) as "now" | "mine"])),
          };
          e.currentTarget.closest("dialog")!.close();
        }}
      >
        <p>
          You and someone else changed the same {places === 1 ? "place" : `${places} places`}. Choose what to have there: you can still change it after. Everything else either of you changed is kept, and
          nothing is saved until you press {save}.
        </p>
        {fields.map((f) => (
          <fieldset class="dw-clash" key={f}>
            <legend>{fieldName(f)}</legend>
            {(["now", "mine"] as const).map((side) => (
              <label key={side}>
                <span>
                  <input type="radio" name={`field-${f}`} value={side} required /> {SAYS[side]}
                </span>
                <p>{wordsFor(f, (side === "now" ? now : mine)[f] ?? "") || <span class="dw-muted">None</span>}</p>
              </label>
            ))}
          </fieldset>
        ))}
        {clashes.map((clash, n) => (
          <ClashBox key={n} clash={clash} n={n} of={clashes.length} under={under[n] ?? null} />
        ))}
        <div class="dw-actions">
          <button type="submit">Use {places === 1 ? "this" : "these"}</button>
          <button type="button" class="secondary" onClick={(e) => e.currentTarget.closest("dialog")!.close()}>
            Not now
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** A page as one side of a change, as a history has it. */
export const sideOf = (p: EditedPage): HistorySide => ({
  title: p.title,
  body: p.content,
  fields: {
    type: p.type,
    status: p.status,
    owner_team: p.owner_team,
    acl: p.acl,
    review_every: p.review_every,
    last_verified: p.last_verified,
    applies_to: p.applies_to,
    description: p.description ?? null,
    supersedes: p.supersedes,
    sources: p.source_count ?? 0,
    source_of_truth: p.source_of_truth ?? null,
    ...(p.fields ? { fields: p.fields } : {}),
  },
});
/** What someone else changed on the page, by the change view a page's history has, loaded when it's asked for. */
export function WhatChanged({ before, after, onClosed }: { before: HistorySide; after: HistorySide; onClosed: () => void }) {
  const [view, setView] = useState<{ View: ComponentType<Parameters<typeof ChangeView>[0]> } | "failed" | null>(null);
  useEffect(() => {
    let live = true;
    import("../diff.js").then(
      (m) => live && setView({ View: m.ChangeView }),
      () => live && setView("failed"),
    );
    return () => {
      live = false;
    };
  }, []);
  return (
    <Dialog label="What changed on the page" class="dw-clashes" onClosed={onClosed}>
      {view === null ? <p class="dw-muted">Loading…</p> : view === "failed" ? <p>This couldn't be loaded: the app may have been updated. The page's history shows it too.</p> : <view.View change={{ before, after }} title="What changed on the page" />}
    </Dialog>
  );
}
