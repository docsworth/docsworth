import type { Ref } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { addDuration, DURATION_RE, formatDate, parseDate, parseDuration } from "../../../../src/core/duration.js";
import { type Collection, type FieldValue, valueText } from "../../../../src/core/page-fields.js";
import { RESTRICTED_PLACEHOLDER } from "../edits.js";
import { asSent, changedFields, fieldProblem, type FieldKey, formOf, isFieldKey, keyOf, labelFor, leftEmpty, type Said } from "../fields.js";
import { changesFiles, type FilesChange, namedIn, type Own } from "../source-files.js";
import type { FieldChanges, PageSources, PageStatus, PageType } from "../types.js";
import { useCall } from "./call.js";
import { FieldInputs } from "./fields.js";
import { ADD_IT, SourceFiles } from "./source-files.js";
import { shortLink, truthNeeds, TruthQuestion, truthWords } from "./truth.js";

// The edit screen's form for a page's own frontmatter fields: its title, type, status, review
// cadence and description, sent as propose_edit's `frontmatter`. The server sets them on the page
// as it is on GitHub and keeps every other byte, so this never handles YAML. The owner, audience
// and last-verified date are shown, never sent: propose_edit refuses them. The page's path is with
// them, though it's no field: it goes as the change's move.
//
// The title is always there to change. The rest are a line of facts, as they are now, with what was
// changed marked, until Details opens their fields; what's wrong with one shows either way.

/** The fields as the form holds them: the description is "" when the page has none, and where its truth lives when it doesn't say. */
export interface Details {
  title: string;
  type: PageType;
  status: PageStatus;
  review_every: string;
  description: string;
  source_of_truth: string;
  /** Each of its collection's fields (../fields.ts), "" where the page says nothing of it. */
  [field: FieldKey]: string | undefined;
}

/**
 * The fields as the form shows them. A description written over several lines (a YAML block)
 * shows on its one line with its breaks as spaces, which is what a change to it sends; left as it
 * is, it isn't sent at all.
 */
export function detailsOf(page: { title: string; type: PageType; status: PageStatus; review_every: string; description?: string | null; source_of_truth?: string | null; collection?: Collection; fields?: Record<string, FieldValue>; invalid_fields?: string[] }): Details {
  const description = (page.description ?? "").replace(/[ \t]*(?:\r\n|\r|\n)+[ \t]*/g, " ").trim();
  return { title: page.title, type: page.type, status: page.status, review_every: page.review_every, description, source_of_truth: page.source_of_truth ?? "", ...formOf(page) };
}

/**
 * What to send: each field whose value differs from the one loaded. Text is trimmed first, so
 * spaces alone change nothing; an emptied description is `null`, which removes it, as is where its
 * truth lives. One of them the reader saw redacted (`titleLocked` and the like) is never sent:
 * written from that view, it would replace a link they can't see.
 */
export function fieldChanges(loaded: Details, now: Details, opts: { descriptionLocked?: boolean; titleLocked?: boolean; truthLocked?: boolean; collection?: Collection; fieldsLocked?: readonly string[] } = {}): FieldChanges {
  const out: FieldChanges = {};
  const title = now.title.trim();
  if (!opts.titleLocked && title !== loaded.title.trim()) out.title = title;
  if (now.type !== loaded.type) out.type = now.type;
  if (now.status !== loaded.status) out.status = now.status;
  if (now.review_every !== loaded.review_every) out.review_every = now.review_every;
  const description = now.description.trim();
  if (!opts.descriptionLocked && description !== loaded.description.trim()) out.description = description || null;
  const truth = now.source_of_truth.trim();
  if (!opts.truthLocked && truth !== loaded.source_of_truth.trim()) out.source_of_truth = truth || null;
  const fields = changedFields(opts.collection, loaded, now, opts.fieldsLocked);
  if (fields.length) out.fields = Object.fromEntries(fields.map((def) => [def.name, asSent(def, now[keyOf(def.name)] ?? "")]));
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
  const truth = truthNeeds(changes.source_of_truth ?? "");
  if (truth) out.push(truth);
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
export const wordsFor = (field: keyof Details | "path", value: string) => (field === "type" ? labelOf(TYPES, value) : field === "status" ? labelOf(STATUSES, value) : field === "review_every" ? cadence(value) : field === "source_of_truth" ? truthWords(value) : isFieldKey(field) ? value.replaceAll("\n", ", ") : value);

/** The files the page describes: how many it names, and the change to them. */
export interface DetailsFiles {
  count: number;
  host?: string;
  own?: Own;
  /** Those it names (`ui_sources`), asked for once the fields are open. */
  load: () => Promise<PageSources>;
  value: FilesChange;
  onChange: (value: FilesChange) => void;
  typed: string;
  onTyped: (typed: string) => void;
}

/** What isn't shown of the files a page names, for the person who may want to take one off. */
const unshown = (r: PageSources, shown: number) => {
  if (!r.checked) return `It names ${r.count}, not shown: ${r.why}.`;
  if (r.problem) return "Its list of files isn't valid, so it can't be changed here: docsworth lint says why.";
  const n = r.sources.length - shown;
  return n > 0 ? `And ${n} not shown: Docsworth couldn't confirm ${n === 1 ? "its repository, or it's one" : "their repositories, or they're ones"} a page can't name.` : null;
};

function PageFiles({ files, field }: { files: DetailsFiles; field: Ref<HTMLInputElement> }) {
  const call = useCall(() => (files.count ? files.load() : Promise.resolve(null)), "files");
  const named = namedIn(call.data);
  const note = call.loading && files.count ? "Looking up the files it names…" : call.error ? "The files it names couldn't be looked up: close Details and open it again to try." : call.data ? unshown(call.data, named.length) : null;
  return <SourceFiles named={named} value={files.value} onChange={files.onChange} typed={files.typed} onTyped={files.onTyped} note={note} host={files.host} own={files.own} field={field} />;
}

export function DetailsForm(props: {
  page: { owner_team: string; acl: string; last_verified: string } & Said;
  loaded: Details;
  value: Details;
  /** An update to apply to the fields as they then are (a state setter's), so two changes in one tick both hold. */
  onChange: (update: (value: Details) => Details) => void;
  /** The reader saw the description redacted: it's shown, and can't be changed here. */
  descriptionLocked: boolean;
  /** The same for the title, and for where its truth lives. */
  titleLocked?: boolean;
  truthLocked?: boolean;
  /** The collection the page is in, whose fields it can say; and those that name a page the reader can't see. */
  collection?: Collection;
  fieldsLocked?: readonly string[];
  /** Whether it can say it follows files: it names some, or they can be named here. */
  code?: boolean;
  /** What else is wrong with the fields, which the screen knows. */
  problem?: string | null;
  /** The page's first heading as the text now has it, if it has one. */
  heading: string | null;
  /** The page's file, under the knowledge root: as opened, and as it is now. Absent where it isn't known. */
  path?: { root: string; loaded: string; value: string; onChange: (path: string) => void; /** A PR's version can't move. */ readOnly: boolean; problem: string | null };
  /** The files it describes. Absent where they can't be named here: a folder, or a change to a PR. */
  files?: DetailsFiles;
  /** Opens the fields at the path, to change it. */
  move?: boolean;
  /** The same, at the files it describes. */
  naming?: boolean;
  /** The same, at where its truth lives. */
  telling?: boolean;
  /** Held still while a PR is being opened. */
  readOnly: boolean;
}) {
  const { loaded, value, path, files } = props;
  const [open, setOpen] = useState(Boolean(props.move || props.telling || (props.naming && files)));
  const pathField = useRef<HTMLInputElement>(null);
  const filesField = useRef<HTMLInputElement>(null);
  const truthField = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    const field = props.move ? pathField.current : props.telling ? truthField.current : props.naming ? filesField.current : null;
    field?.focus();
    // The focus brings it only to the screen's edge, which on a phone is under what sticks to the foot.
    field?.scrollIntoView({ block: "center" });
  }, []);
  const set = (patch: Partial<Details>) => props.onChange((d) => ({ ...d, ...patch }) as Details);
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
  const changes = fieldChanges(loaded, value, { descriptionLocked: props.descriptionLocked, titleLocked: props.titleLocked, truthLocked: props.truthLocked, collection: props.collection, fieldsLocked: props.fieldsLocked });
  const its = changedFields(props.collection, loaded, value, props.fieldsLocked);
  const problems = [...detailProblems(changes), ...its.flatMap((def) => fieldProblem(def, value[keyOf(def.name)] ?? "") ?? []), ...(props.problem ? [props.problem] : []), ...(path?.problem ? [path.problem] : [])];
  const facts: [name: string, value: string, changed: boolean][] = [
    ["Type", wordsFor("type", value.type), "type" in changes],
    ["Status", wordsFor("status", value.status), "status" in changes],
    ["Review every", wordsFor("review_every", value.review_every), "review_every" in changes],
    ...(path ? [["Path", path.value.trim() || "none", path.value.trim() !== path.loaded] as [string, string, boolean]] : []),
    ["Description", value.description.trim() || (props.descriptionLocked ? "not shown" : "none"), "description" in changes],
    // Only where there's something to say: most pages don't state it, and a line of these is a line of text less. A link goes in short.
    ...(value.source_of_truth || props.truthLocked || "source_of_truth" in changes ? [["Where its truth lives", props.truthLocked ? "not shown" : /^https?:/i.test(value.source_of_truth) ? shortLink(value.source_of_truth) : wordsFor("source_of_truth", value.source_of_truth), "source_of_truth" in changes] as [string, string, boolean]] : []),
    ...(files ? [["Files it describes", String(files.count - files.value.remove.length + files.value.add.length || "none"), changesFiles(files.value)] as [string, string, boolean]] : []),
    // Of its collection's fields, those it says anything of, or did.
    ...(props.collection?.fields ?? []).filter((def) => value[keyOf(def.name)] || its.includes(def)).map((def): [string, string, boolean] => {
      const text = value[keyOf(def.name)] ?? "";
      const words = def.type === "checkbox" && (text === "true" || text === "false") ? valueText(text === "true") : wordsFor(keyOf(def.name), text);
      return [labelFor(keyOf(def.name)), words || "none", its.includes(def)];
    }),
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
          {/* In this row, whose fields have a line under them already: a row of its own would come off the text below. */}
          <TruthQuestion value={value.source_of_truth} onChange={(source_of_truth) => set({ source_of_truth })} code={Boolean(props.code)} locked={props.truthLocked} field={truthField} />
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
        {path?.readOnly && <p class="dw-muted">A change to your PR can't move the page, or name the files it describes: open a new PR for that.</p>}
        {props.collection && (
          <FieldInputs collection={props.collection} value={(name) => value[keyOf(name)] ?? ""} onChange={(name, text) => set({ [keyOf(name)]: text })} locked={props.fieldsLocked} had={(name) => leftEmpty(props.page, name)} />
        )}
        {files && open && <PageFiles files={files} field={filesField} />}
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
      {files && !open && files.typed.trim() !== "" && <div class="dw-note">{ADD_IT}</div>}
      {problems.map((p) => (
        <div class="dw-note dw-error" role="alert">
          {p}
        </div>
      ))}
    </fieldset>
  );
}
