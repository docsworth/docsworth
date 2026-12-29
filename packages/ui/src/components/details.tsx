import { useEffect, useRef, useState } from "preact/hooks";
import { addDuration, DURATION_RE, formatDate, parseDate, parseDuration } from "../../../../src/core/duration.js";
import { RESTRICTED_PLACEHOLDER } from "../edits.js";
import type { FieldChanges, PageStatus, PageType } from "../types.js";

// The edit screen's form for a page's own frontmatter fields: its title, type, status, review
// cadence and description, sent as propose_edit's `frontmatter`. The server sets them on the page
// as it is on GitHub and keeps every other byte, so this never handles YAML. The owner, audience
// and last-verified date are shown, never sent: propose_edit refuses them. The page's path is with
// them, though it's no field: it goes as the change's move.
//
// The title is always there to change. The rest are a line of facts, as they are now, with what was
// changed marked, until Details opens their fields; what's wrong with one shows either way.

/** The five fields as the form holds them: the description is "" when the page has none. */
export interface Details {
  title: string;
  type: PageType;
  status: PageStatus;
  review_every: string;
  description: string;
}

/**
 * The fields as the form shows them. A description written over several lines (a YAML block)
 * shows on its one line with its breaks as spaces, which is what a change to it sends; left as it
 * is, it isn't sent at all.
 */
export function detailsOf(page: { title: string; type: PageType; status: PageStatus; review_every: string; description?: string | null }): Details {
  const description = (page.description ?? "").replace(/[ \t]*(?:\r\n|\r|\n)+[ \t]*/g, " ").trim();
  return { title: page.title, type: page.type, status: page.status, review_every: page.review_every, description };
}

/**
 * What to send: each field whose value differs from the one loaded. Text is trimmed first, so
 * spaces alone change nothing; an emptied description is `null`, which removes it. A title or
 * description the reader saw redacted (`titleLocked`, `descriptionLocked`) is never sent:
 * written from that view, it would replace a link they can't see.
 */
export function fieldChanges(loaded: Details, now: Details, opts: { descriptionLocked?: boolean; titleLocked?: boolean } = {}): FieldChanges {
  const out: FieldChanges = {};
  const title = now.title.trim();
  if (!opts.titleLocked && title !== loaded.title.trim()) out.title = title;
  if (now.type !== loaded.type) out.type = now.type;
  if (now.status !== loaded.status) out.status = now.status;
  if (now.review_every !== loaded.review_every) out.review_every = now.review_every;
  const description = now.description.trim();
  if (!opts.descriptionLocked && description !== loaded.description.trim()) out.description = description || null;
  return out;
}

/**
 * What the server would refuse in the fields about to be sent (fieldChanges'), said before
 * anything is. Only those: a page may already have a longer description than the form would
 * take, and it's kept as long as nobody changes it.
 */
export function detailProblems(changes: FieldChanges): string[] {
  const out: string[] = [];
  if (changes.title !== undefined) {
    if (!changes.title) out.push("A title is needed.");
    else if (changes.title.length > 200) out.push("The title is over 200 characters.");
  }
  if (typeof changes.description === "string" && changes.description.length > 280) out.push("The description is over 280 characters.");
  // What the server refuses in either: a tab or another control character (a pasted one), C1
  // and U+2028/9 included, and the placeholder.
  for (const field of ["title", "description"] as const) {
    const v = changes[field];
    if (typeof v !== "string") continue;
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v)) out.push(`The ${field} holds a tab or a control character, which can't be saved.`);
    if (v.includes(RESTRICTED_PLACEHOLDER)) out.push(`The ${field} can't hold ${RESTRICTED_PLACEHOLDER}, which stands in for a link you can't see.`);
  }
  if (changes.review_every !== undefined && !DURATION_RE.test(changes.review_every)) out.push("Review every needs a number from 1 to 9999.");
  return out;
}

const TYPES: [PageType, string][] = [
  ["runbook", "Runbook"],
  ["guide", "Guide"],
  ["service", "Service"],
  ["policy", "Policy"],
  ["adr", "Decision (ADR)"],
];
const STATUSES: [PageStatus, string][] = [
  ["canonical", "Canonical"],
  ["draft", "Draft"],
  ["deprecated", "Deprecated (retired)"],
];
const UNITS: [string, string][] = [
  ["d", "days"],
  ["w", "weeks"],
  ["m", "months"],
  ["y", "years"],
];

/** A review cadence as the form holds it: a count (maybe empty, while typed) and a unit. */
const split = (every: string) => {
  const m = /^(\d*)([dwmy])$/.exec(every);
  return [m?.[1] ?? "", m?.[2] ?? "d"] as const;
};

/** A review cadence as it's read. */
const cadence = (every: string) => {
  const [n, unit] = split(every);
  const units = UNITS.find(([v]) => v === unit)![1];
  return `${n || "?"} ${n === "1" ? units.slice(0, -1) : units}`;
};
const labelOf = (of: readonly [string, string][], value: string) => of.find(([v]) => v === value)?.[1] ?? value;
/** A field's value as the form words it. */
export const wordsFor = (field: keyof Details | "path", value: string) => (field === "type" ? labelOf(TYPES, value) : field === "status" ? labelOf(STATUSES, value) : field === "review_every" ? cadence(value) : value);

export function DetailsForm(props: {
  page: { owner_team: string; acl: string; last_verified: string };
  loaded: Details;
  value: Details;
  /** An update to apply to the fields as they then are (a state setter's), so two changes in one tick both hold. */
  onChange: (update: (value: Details) => Details) => void;
  /** The reader saw the description redacted: it's shown, and can't be changed here. */
  descriptionLocked: boolean;
  /** The same for the title. */
  titleLocked?: boolean;
  /** The page's first heading as the text now has it, if it has one. */
  heading: string | null;
  /** The page's file, under the knowledge root: as opened, and as it is now. Absent where it isn't known. */
  path?: { root: string; loaded: string; value: string; onChange: (path: string) => void; /** A PR's version can't move. */ readOnly: boolean; problem: string | null };
  /** Opens the fields at the path, to change it. */
  move?: boolean;
  /** Held still while a PR is being opened. */
  readOnly: boolean;
}) {
  const [open, setOpen] = useState(Boolean(props.move));
  const pathField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (props.move) pathField.current?.focus();
  }, []);
  const { loaded, value, path } = props;
  const set = (patch: Partial<Details>) => props.onChange((d) => ({ ...d, ...patch }));
  const [count, unit] = split(value.review_every);
  // Digits only (a pasted "-5" is 5), so the value always splits back into a count and a unit.
  const setCount = (raw: string) => {
    const digits = raw.replace(/\D/g, "").replace(/^0+(?=\d)/, "");
    props.onChange((d) => ({ ...d, review_every: `${digits}${split(d.review_every)[1]}` }));
  };
  const setUnit = (u: string) => props.onChange((d) => ({ ...d, review_every: `${split(d.review_every)[0]}${u}` }));
  const from = parseDate(props.page.last_verified);
  const every = parseDuration(value.review_every);
  const due = from && every ? formatDate(addDuration(from, every)) : null;
  const changes = fieldChanges(loaded, value, { descriptionLocked: props.descriptionLocked, titleLocked: props.titleLocked });
  const problems = [...detailProblems(changes), ...(path?.problem ? [path.problem] : [])];
  const facts: [name: string, value: string, changed: boolean][] = [
    ["Type", wordsFor("type", value.type), "type" in changes],
    ["Status", wordsFor("status", value.status), "status" in changes],
    ["Review every", wordsFor("review_every", value.review_every), "review_every" in changes],
    ...(path ? [["Path", path.value.trim() || "none", path.value.trim() !== path.loaded] as [string, string, boolean]] : []),
    ["Description", value.description.trim() || (props.descriptionLocked ? "not shown" : "none"), "description" in changes],
  ];
  return (
    <fieldset class="dw-fields" disabled={props.readOnly}>
      <legend>Details</legend>
      <div class="dw-title-field">
        <label>
          <span>Title</span>
          <input name="title" autocomplete="off" maxLength={200} readOnly={props.titleLocked} value={value.title} onInput={(e) => set({ title: e.currentTarget.value })} />
        </label>
        <button type="button" class="secondary" aria-expanded={open} aria-controls="dw-edit-fields" onClick={() => setOpen(!open)}>
          Details
        </button>
      </div>
      {props.titleLocked && <div class="dw-note">Its title names a page you can't see, so only its owners can change it.</div>}
      <div class="dw-edit-facts">
        <dl class="dw-details dw-fixed">
          <div>
            <dt>Owner</dt>
            <dd>{props.page.owner_team}</dd>
          </div>
          <div>
            <dt>Audience</dt>
            <dd>{props.page.acl}</dd>
          </div>
          <div>
            <dt>Last verified</dt>
            <dd>{props.page.last_verified}</dd>
          </div>
        </dl>
        {!open && (
          <dl class="dw-details">
            {facts.map(([name, value, changed]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>
                  {value}
                  {changed && (
                    <>
                      {" "}
                      <span class="dw-badge warn">changed</span>
                    </>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>
      <div id="dw-edit-fields" class="dw-more-fields" hidden={!open}>
        <div class="dw-row">
          <label>
            <span>Type</span>
            <select name="type" value={value.type} onChange={(e) => set({ type: e.currentTarget.value as PageType })}>
              {TYPES.map(([v, label]) => (
                <option value={v}>{label}</option>
              ))}
            </select>
          </label>
          <label>
            <span>Status</span>
            <select name="status" value={value.status} onChange={(e) => set({ status: e.currentTarget.value as PageStatus })}>
              {/* Only verify makes a page canonical (its owner check is live), on GitHub as in a folder. */}
              {STATUSES.filter(([v]) => v !== "canonical" || loaded.status === "canonical").map(([v, label]) => (
                <option value={v}>{label}</option>
              ))}
            </select>
          </label>
          <div class="dw-field">
            <span>Review every</span>
            <span class="dw-period">
              <input name="review_n" type="number" min={1} max={9999} aria-label="Review every, how many" value={count} onInput={(e) => setCount(e.currentTarget.value)} />
              <select name="review_unit" aria-label="Review every, unit" value={unit} onChange={(e) => setUnit(e.currentTarget.value)}>
                {UNITS.map(([v, label]) => (
                  <option value={v}>{label}</option>
                ))}
              </select>
            </span>
            {due && <span class="dw-muted">from {props.page.last_verified}, next due {due}</span>}
          </div>
        </div>
        <label>
          <span>
            Description<span class="dw-muted"> · one line, used in search{props.descriptionLocked ? "" : ` · ${value.description.trim().length}/280`}</span>
          </span>
          <input name="description" autocomplete="off" readOnly={props.descriptionLocked} value={value.description} onInput={(e) => set({ description: e.currentTarget.value })} />
        </label>
        {props.descriptionLocked && <div class="dw-note">It links to a page you can't see, so only its owners can change it.</div>}
        {path && (
          <label>
            <span>
              Path<span class="dw-muted"> · under {path.root}/ · change it to move the page; links to it in pages you can see follow it</span>
            </span>
            <input ref={pathField} name="path" autocomplete="off" spellcheck={false} value={path.value} readOnly={path.readOnly} onInput={(e) => path.onChange(e.currentTarget.value)} />
          </label>
        )}
        {path?.readOnly && <p class="dw-muted">A change to your PR can't move the page: open a new PR to move it.</p>}
        {loaded.status === "draft" && <div class="dw-note">To make it canonical, someone on {props.page.owner_team} verifies it: Verify is under the page's notice that it's a draft.</div>}
        {loaded.status === "deprecated" && <div class="dw-note">To make it canonical again, make it a draft, then someone on {props.page.owner_team} verifies it.</div>}
        <p class="dw-muted">Verify sets the last-verified date. The owners change the owner and audience in a change of their own.</p>
      </div>
      {/* What a change means, and what's wrong with one: whether or not its field is open. */}
      {changes.description === null && <div class="dw-note">Left empty, the description is removed.</div>}
      {changes.status === "deprecated" && <div class="dw-note">Retired: agents never cite it, search lists it as excluded, and stale stops listing it.</div>}
      {changes.type !== undefined && (
        <div class="dw-note">Lint warns when a page's type doesn't match its folder: runbooks/ holds runbooks, decisions/ ADRs and services/ services.</div>
      )}
      {changes.title !== undefined && props.heading !== null && props.heading.trim() === loaded.title.trim() && (
        <div class="dw-note">The page's first heading still says “{loaded.title}”: change it in the text too if it should match.</div>
      )}
      {problems.map((p) => (
        <div class="dw-note dw-error" role="alert">
          {p}
        </div>
      ))}
    </fieldset>
  );
}
