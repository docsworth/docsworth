import { diffLines } from "diff";
import type { ComponentChildren } from "preact";
import type { HistoryChange, HistoryFields, HistorySide } from "../types.js";

// One history entry's change, or the change waiting on a page in local mode, for the web app's page
// view: its own chunk, loaded the first time someone opens one. The sides come redacted from the
// server (ui_history, ui_page's `verified`); this diffs them line by line and shows them as text,
// never HTML.

type Shown = Extract<HistorySide, { body: string }>;
const shown = (s: HistorySide): s is Shown => "body" in s;

const FIELD_LABEL: Record<keyof HistoryFields, string> = {
  type: "type",
  status: "status",
  owner_team: "owner",
  acl: "audience",
  review_every: "review every",
  last_verified: "last verified",
  applies_to: "applies to",
  description: "description",
  supersedes: "supersedes",
  sources: "sources",
};

/** Lines of unchanged text kept on each side of a change; longer runs fold to a marker. */
const CONTEXT = 3;
/**
 * The most lines changed that are compared line by line. Past it, the old text shows removed and
 * the new added: an unbounded diff of two different 1 MB versions held the tab for seconds.
 */
const MAX_EDIT = 1000;

type Line = { kind: "add" | "del" | "same" | "fold"; text: string };

/** The two bodies line by line, unchanged runs folded to CONTEXT lines either side of a change. */
export function diffBody(before: string, after: string): Line[] {
  const parts = diffLines(before, after, { maxEditLength: MAX_EDIT }) ?? [
    { value: before, removed: true, added: false, count: 0 },
    { value: after, added: true, removed: false, count: 0 },
  ];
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

const fieldText = (v: unknown) => (Array.isArray(v) ? v.join(", ") || "none" : v === null || v === "" ? "none" : String(v));

function sideNote(s: HistorySide, which: "before" | "after"): string | null {
  if ("absent" in s) return which === "before" ? "The page was added in this change." : "The page was removed in this change.";
  if ("withheld" in s) return `The page ${which} this change isn't shown here.`;
  return null;
}

/**
 * A change's two sides. A history entry's is headed by its commit (`sha`); a waiting change's by
 * `title`. `sourcesChanged`: a source's pin moved, which the sides' counts alone can't show.
 */
export function ChangeView({
  change,
  sha,
  title,
  date,
  author,
  sourcesChanged,
  note = sideNote,
  onClose,
}: {
  change: Pick<HistoryChange, "before" | "after">;
  sha?: string;
  title?: ComponentChildren;
  date?: string;
  author?: string;
  sourcesChanged?: boolean;
  /** What to say of a side with no text; a change's own words without it. */
  note?: (side: HistorySide, which: "before" | "after") => string | null;
  /** Without it, no Close: the change is the view, not a panel in one. */
  onClose?: () => void;
}) {
  // A side missing from the answer reads as not shown.
  const before: HistorySide = change.before ?? { withheld: true };
  const after: HistorySide = change.after ?? { withheld: true };
  const notes = [note(before, "before"), note(after, "after")].filter((n): n is string => n !== null);
  const fields = shown(before) && shown(after) ? (Object.keys(FIELD_LABEL) as (keyof HistoryFields)[]).filter((k) => fieldText(before.fields[k]) !== fieldText(after.fields[k])) : [];
  // A pin replaced one for one leaves the count as it was: said, without naming the sources.
  const pinsMoved = Boolean(sourcesChanged) && shown(before) && shown(after) && !fields.includes("sources");
  const titleChanged = shown(before) && shown(after) && before.title !== after.title;
  const lines = diffBody(shown(before) ? before.body : "", shown(after) ? after.body : "");
  return (
    <section class="dw-change" aria-label="Change">
      <header>
        <h2>
          {title ?? (
            <>
              Change <code>{(sha ?? "").slice(0, 7)}</code>
            </>
          )}
        </h2>
        <span class="dw-muted">{[date, author].filter(Boolean).join(" · ")}</span>
        {onClose && (
          <button type="button" class="secondary dw-small" onClick={onClose}>
            Close
          </button>
        )}
      </header>
      {notes.map((n) => (
        <p class="dw-muted" key={n}>
          {n}
        </p>
      ))}
      {(titleChanged || fields.length > 0 || pinsMoved) && (
        <dl class="dw-change-fields">
          {titleChanged && (
            <div>
              <dt>title</dt>
              <dd>
                <del>{(before as Shown).title}</del> → <ins>{(after as Shown).title}</ins>
              </dd>
            </div>
          )}
          {fields.map((k) => (
            <div key={k}>
              <dt>{FIELD_LABEL[k]}</dt>
              <dd>
                <del>{fieldText((before as Shown).fields[k])}</del> → <ins>{fieldText((after as Shown).fields[k])}</ins>
              </dd>
            </div>
          ))}
          {pinsMoved && (
            <div>
              <dt>{FIELD_LABEL.sources}</dt>
              <dd>sources changed</dd>
            </div>
          )}
        </dl>
      )}
      {(shown(before) || shown(after)) && (
        <pre class="dw-diff">
          {lines.map((l, i) => (
            <span key={i} class={l.kind === "same" ? undefined : `dw-${l.kind}`}>
              {l.kind === "fold" ? `\u22EF ${l.text}\n` : `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "} ${l.text}\n`}
            </span>
          ))}
        </pre>
      )}
    </section>
  );
}
