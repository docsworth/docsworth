import type { ComponentChildren } from "preact";
import { useMemo } from "preact/hooks";
import { lengthChange, saidLength } from "../../../../src/core/length.js";
import { diffBody } from "../../../../src/core/line-diff.js";
import { fieldLabel, type FieldValue, valueText } from "../../../../src/core/page-fields.js";
import type { HistoryChange, HistoryFields, HistorySide, SourceChange } from "../types.js";
import { truthFact } from "./truth.js";

// One history entry's change, or the change waiting on a page in local mode, for the web app's page
// view: its own chunk, loaded the first time someone opens one. The sides come redacted from the
// server (ui_history, ui_page's `verified`); this diffs them line by line and shows them as text,
// never HTML.

type Shown = Extract<HistorySide, { body: string }>;
const shown = (s: HistorySide): s is Shown => "body" in s;

const FIELD_LABEL: Record<Exclude<keyof HistoryFields, "fields">, string> = {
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
  source_of_truth: "where its truth lives",
};

const fieldText = (k: keyof typeof FIELD_LABEL, v: unknown) => (k === "source_of_truth" ? truthFact(String(v ?? "")) : Array.isArray(v) ? v.join(", ") || "none" : v === null || v === "" ? "none" : String(v));

function sideNote(s: HistorySide, which: "before" | "after"): string | null {
  if ("absent" in s) return which === "before" ? "The page was added in this change." : "The page was removed in this change.";
  if ("withheld" in s) return `The page ${which} this change isn't shown here.`;
  return null;
}

/** What one side says of a field of its collection: a list's entries apart, and nothing told from the word. */
const FieldSaid = ({ value }: { value: FieldValue | undefined }) =>
  value === undefined ? (
    <span class="dw-muted">none</span>
  ) : Array.isArray(value) ? (
    <span class="dw-tags">
      {value.map((v: string, i: number) => (
        <span class="dw-tag" key={i}>
          {v}
        </span>
      ))}
    </span>
  ) : (
    <>{valueText(value)}</>
  );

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
  const fields = shown(before) && shown(after) ? (Object.keys(FIELD_LABEL) as (keyof typeof FIELD_LABEL)[]).filter((k) => fieldText(k, before.fields[k]) !== fieldText(k, after.fields[k])) : [];
  // Its collection's: each that either side says something else of.
  const [had, has] = [before, after].map((s): Record<string, FieldValue> => (shown(s) && s.fields.fields) || {}) as [Record<string, FieldValue>, Record<string, FieldValue>];
  const valueIn = (of: Record<string, FieldValue>, name: string) => (Object.hasOwn(of, name) ? of[name] : undefined);
  const its = shown(before) && shown(after) ? [...new Set([...Object.keys(had), ...Object.keys(has)])].filter((name) => JSON.stringify(valueIn(had, name)) !== JSON.stringify(valueIn(has, name))) : [];
  // A pin replaced one for one leaves the count as it was: said, without naming the sources.
  const pinsMoved = Boolean(sourcesChanged) && shown(before) && shown(after) && !fields.includes("sources");
  const titleChanged = shown(before) && shown(after) && before.title !== after.title;
  // Between the texts its reader is shown, as the lines under it are.
  const length = useMemo(() => (shown(before) && shown(after) ? lengthChange(before.body, after.body) : null), [change]);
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
      {(titleChanged || fields.length > 0 || its.length > 0 || pinsMoved) && (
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
                <del>{fieldText(k, (before as Shown).fields[k])}</del> → <ins>{fieldText(k, (after as Shown).fields[k])}</ins>
              </dd>
            </div>
          ))}
          {its.map((name) => (
            <div key={`fields.${name}`}>
              <dt>{fieldLabel(name).toLowerCase()}</dt>
              <dd>
                <del>
                  <FieldSaid value={valueIn(had, name)} />
                </del>{" "}
                →{" "}
                <ins>
                  <FieldSaid value={valueIn(has, name)} />
                </ins>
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
      {length && <p class="dw-muted dw-num">{saidLength(length)}</p>}
      {(shown(before) || shown(after)) && <Lines before={shown(before) ? before.body : ""} after={shown(after) ? after.body : ""} />}
    </section>
  );
}

/** Two texts line by line, as text: never HTML. */
function Lines({ before, after }: { before: string; after: string }) {
  return (
    <pre class="dw-diff">
      {diffBody(before, after).map((l, i) => (
        <span key={i} class={l.kind === "same" ? undefined : `dw-${l.kind}`}>
          {l.kind === "fold" ? `\u22EF ${l.text}\n` : `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "} ${l.text}\n`}
        </span>
      ))}
    </pre>
  );
}

/**
 * What changed in a file the page describes, since the commit the page was last checked against. It
 * names the file the server answered for: the page's sources may have changed since the list was drawn.
 */
export function SourceChangeView({ change, onClose }: { change: SourceChange; onClose: () => void }) {
  const { path, repo, commit } = change;
  return (
    <section class="dw-change" aria-label="What changed in the source">
      <header>
        <h2>{path ? <code>{path}</code> : "A source"}</h2>
        {repo && commit && (
          <span class="dw-muted">
            in {repo}, {change.state === "changed" ? "changed since" : "as at"} <code>{commit}</code>
          </span>
        )}
        <button type="button" class="secondary dw-small" onClick={onClose}>
          Close
        </button>
      </header>
      {change.state === "unchecked" ? (
        <p class="dw-muted">Not checked: {change.reason}.</p>
      ) : change.state === "unchanged" ? (
        <p class="dw-muted">The {change.folder ? "folder" : "file"} is as it was: nothing has changed.</p>
      ) : change.before !== undefined && change.after !== undefined ? (
        <Lines before={change.before} after={change.after} />
      ) : (
        <p class="dw-muted">
          {change.why ? `Its lines aren't shown: ${change.why}.` : "The file is gone from the default branch, or isn't a regular file there now."}
          {/^https:\/\//.test(change.compare_url) && (
            <>
              {" "}
              <a href={change.compare_url} target="_blank" rel="noopener noreferrer">
                The change on GitHub
              </a>
            </>
          )}
        </p>
      )}
    </section>
  );
}
