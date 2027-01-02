import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { type View, viewOf, viewText } from "../../../../src/core/collection-view.js";
import { choicesOf, type Collection, COLUMNS, fieldLabel, valueText } from "../../../../src/core/page-fields.js";
import { folderHref } from "../folders.js";
import { hashFor } from "../headings.js";
import { pageRoute } from "../markdown.js";
import type { FolderPage, PageFields, PageSummary } from "../types.js";
import { CitableBadge, ErrorNotice, Link, type Navigate } from "./basics.js";
import type { Kept } from "./call.js";
import { Value } from "./fields.js";
import { Others } from "./personal.js";

// A collection's folder as a table, or as a board of one field's options (`ui_folder`): its own chunk, loaded where a
// folder is one. The server sorts, narrows, groups and counts, by what it shows this reader. How it's shown is in the
// address, by names the config declares alone; a filter by another field's value is a page's words, so it's kept here and
// goes with the view. Read only: a card opens its page. Titles and values are text nodes.

type Row = PageSummary & PageFields;
const OWN: Record<(typeof COLUMNS)[number], string> = { title: "Page", owner_team: "Owner", last_verified: "Verified" };
const labelOf = (column: string) => (Object.hasOwn(OWN, column) ? OWN[column as keyof typeof OWN] : fieldLabel(column));
/** The most pages a table gives. */
const ALL = 1000;

/** Where a view of the collection is, or null for one no address can hold: it's too long. */
export function viewHref(path: string, collection: Collection, view: View): string | null {
  const text = viewText(collection, view);
  const hash = text ? hashFor(text) : "";
  return hash === null ? null : folderHref(path) + hash;
}

/** A page's title, and what a reader should know of it before opening it. */
function Title({ page, navigate }: { page: Row; navigate: Navigate }) {
  return (
    <>
      <Link href={pageRoute(page.id)} navigate={navigate}>
        {page.title}
      </Link>{" "}
      {!page.citable && (page.status === "canonical" ? <span class="dw-badge bad">{page.sla_state === "overdue" ? "past review date" : "not citable"}</span> : <CitableBadge page={page} />)}
    </>
  );
}

interface Shown {
  collection: Collection;
  view: View;
  rows: Row[];
  navigate: Navigate;
}

function Table({ collection, view, rows, navigate, sortHref }: Shown & { sortHref: (by: string) => string | null }) {
  const head = (column: string) => {
    const on = view.sort.by === column;
    const href = sortHref(column);
    return (
      <th scope="col" key={column} aria-sort={on ? (view.sort.down ? "descending" : "ascending") : undefined}>
        {href === null ? (
          labelOf(column)
        ) : (
          <Link href={href} navigate={navigate} class="dw-sort-link">
            {labelOf(column)}
          </Link>
        )}
      </th>
    );
  };
  return (
    <div class="dw-scroll">
      <table class="dw-table dw-collection">
        <thead>
          <tr>
            {head("title")}
            {collection.fields.map((def) => head(def.name))}
            {head("owner_team")}
            {head("last_verified")}
          </tr>
        </thead>
        <tbody>
          {rows.map((page) => (
            <tr key={page.id}>
              <th scope="row">
                <Title page={page} navigate={navigate} />
              </th>
              {collection.fields.map((def) => (
                <td key={def.name} class={(def.type === "number" || def.type === "date") && !page.invalid_fields?.includes(def.name) ? "dw-num" : undefined}>
                  <Value def={def} value={page.fields?.[def.name]} invalid={page.invalid_fields?.includes(def.name) ?? false} />
                </td>
              ))}
              <td>
                <Link href={`/t/${encodeURIComponent(page.owner_team)}`} navigate={navigate}>
                  {page.owner_team}
                </Link>
              </td>
              <td class="dw-num">{page.last_verified}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Board({ collection, view, rows, groups, navigate, tableHref }: Shown & { groups: NonNullable<FolderPage["groups"]>; tableHref: (option: string) => string | null }) {
  const by = view.group!;
  /** What the page says of it, where that's an option. */
  const optionOf = (page: Row) => (page.invalid_fields?.includes(by) ? null : ((page.fields?.[by] as string | undefined) ?? null));
  return (
    <div class="dw-board">
      {groups.map(({ option, total }) => {
        const cards = rows.filter((page) => optionOf(page) === option);
        const all = option === null ? null : tableHref(option);
        return (
          <section key={option ?? ""} aria-label={`${fieldLabel(by)}: ${option ?? "not set"}`}>
            <h3>
              {option === null ? <span class="dw-muted">Not set</span> : <span class="dw-tag">{option}</span>} <span class="dw-muted dw-num">{total}</span>
            </h3>
            {total === 0 && <p class="dw-muted">None</p>}
            <ul>
              {cards.map((page) => (
                <li key={page.id}>
                  <Title page={page} navigate={navigate} />
                  <dl>
                    {collection.fields
                      .filter((def) => page.fields?.[def.name] !== undefined && (def.name !== by || option === null))
                      .map((def) => (
                        <div key={def.name}>
                          <dt>{fieldLabel(def.name)}</dt>
                          <dd>
                            <Value def={def} value={page.fields![def.name]} invalid={page.invalid_fields?.includes(def.name) ?? false} />
                          </dd>
                        </div>
                      ))}
                  </dl>
                </li>
              ))}
            </ul>
            {total > cards.length && (
              <p class="dw-muted">
                The first {cards.length} of {total}.{" "}
                {all && (
                  <Link href={all} navigate={navigate}>
                    All of them, as a table
                  </Link>
                )}
              </p>
            )}
          </section>
        );
      })}
    </div>
  );
}

const pick = (e: { currentTarget: { value: string } }) => e.currentTarget.value;
/** The list's line for a value that isn't in it. */
const TYPED = "typed";
/** Once, as it's drawn. */
const focus = (el: HTMLInputElement | null): void => el?.focus();

/** `list`: the folder's own call, asked again for another view. */
export function CollectionPages({ list, path, navigate, more }: { list: Kept<FolderPage>; path: string; navigate: Navigate; more: ComponentChildren }) {
  const f = list.data!;
  const collection = f.collection!;
  // What was last asked for, which the answer that's up may not have come to yet: a second change is made to that, so the first isn't lost.
  const view = viewOf(collection, (list.args.view as string | undefined) ?? "");
  /** The filters the address can't hold, by words of a page: kept here. */
  const kept = (list.args.where ?? {}) as Record<string, string>;
  const go = (change: Partial<View>) => viewHref(path, collection, { ...view, ...change });
  /** Asks for the view, and puts it in the address, but for one too long for that, which is only asked for. */
  const show = (change: Partial<View>) => {
    list.ask({ ...list.args, view: viewText(collection, { ...view, ...change }) || undefined, limit: undefined });
    const href = go(change);
    if (href !== null) navigate(href);
  };
  const keep = (where: Record<string, string>) => list.ask({ ...list.args, where, limit: undefined });
  const without = (where: Readonly<Record<string, string>>, name: string) => Object.fromEntries(Object.entries(where).filter(([n]) => n !== name));
  const narrow = (name: string, value: string) => {
    // Only what the config declares may be in the address.
    if (choicesOf(collection.fields.find((d) => d.name === name)!).includes(value)) show({ where: { ...view.where, [name]: value } });
    else keep({ ...kept, [name]: value });
  };
  const widen = (name: string) => (Object.hasOwn(kept, name) ? keep(without(kept, name)) : show({ where: without(view.where, name) }));
  const boards = collection.fields.filter((d) => d.type === "select");
  const filters = collection.fields.map((def) => ({ def, values: choicesOf(def).length ? choicesOf(def) : (f.values?.[def.name] ?? []), typed: f.typed?.includes(def.name) ?? false })).filter((o) => o.values.length || o.typed);
  /** The field whose value is being typed, for one with more than the list offers. */
  const [asking, setAsking] = useState<string | null>(null);
  const asked = filters.find((o) => o.def.name === asking)?.def;
  const said = (name: string, value: string) => (collection.fields.find((d) => d.name === name)?.type === "checkbox" ? valueText(value === "true") : value);
  const columns = ["title", ...collection.fields.map((d) => d.name), "owner_team", "last_verified"];
  const sorted = `${view.sort.down ? "-" : ""}${view.sort.by}`;
  const on = Object.entries({ ...view.where, ...kept });
  return (
    <>
      <form
        class="dw-filters dw-collection-tools"
        aria-label="How the pages are shown"
        onSubmit={(e) => {
          e.preventDefault();
          const value = (e.currentTarget.elements.namedItem("value") as HTMLInputElement | null)?.value.trim();
          if (!asked || !value) return;
          setAsking(null);
          narrow(asked.name, value);
        }}
      >
        {boards.length > 0 && (
          <label>
            <span>Show as</span>
            <select value={view.group ?? ""} onChange={(e) => show({ group: pick(e) || null })}>
              <option value="">Table</option>
              {boards.map((d) => (
                <option value={d.name} key={d.name}>
                  Board by {fieldLabel(d.name).toLowerCase()}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          <span>Sort by</span>
          <select
            value={sorted}
            onChange={(e) => {
              const v = pick(e);
              show({ sort: { by: v.replace(/^-/, ""), down: v.startsWith("-") } });
            }}
          >
            {columns.flatMap((c) => [
              <option value={c} key={c}>
                {labelOf(c)}
              </option>,
              <option value={`-${c}`} key={`-${c}`}>
                {labelOf(c)}, last first
              </option>,
            ])}
          </select>
        </label>
        {filters.length > 0 && (
          <label>
            <span>Only where</span>
            {/* Back to its first line once one's picked: what's in force is listed below, each with a way out. */}
            <select
              value=""
              onChange={(e) => {
                const [at, n] = pick(e).split(":") as [string, string];
                e.currentTarget.value = "";
                const { def, values } = filters[Number(at)]!;
                setAsking(n === TYPED ? def.name : null);
                if (n !== TYPED) narrow(def.name, values[Number(n)]!);
              }}
            >
              <option value="">Any value</option>
              {filters.map(({ def, values, typed }, at) => (
                <optgroup label={fieldLabel(def.name)} key={def.name}>
                  {values.map((v, n) => (
                    <option value={`${at}:${n}`} key={v}>
                      {said(def.name, v)}
                    </option>
                  ))}
                  {typed && <option value={`${at}:${TYPED}`}>{values.length ? "Another…" : "Type one…"}</option>}
                </optgroup>
              ))}
            </select>
          </label>
        )}
        {asked && (
          <div class="dw-typed" key={asked.name}>
            <label>
              <span>{fieldLabel(asked.name)} is</span>
              {asked.type === "date" ? <input name="value" type="date" required ref={focus} /> : <input name="value" inputMode={asked.type === "number" ? "decimal" : undefined} autocomplete="off" required ref={focus} />}
            </label>
            <button class="secondary dw-small">Show</button>
            <button type="button" class="secondary dw-small" onClick={() => setAsking(null)}>
              Cancel
            </button>
          </div>
        )}
      </form>
      {on.length > 0 && (
        <p class="dw-only-where">
          {on.map(([name, value]) => (
            <button type="button" class="secondary dw-small" key={name} aria-label={`Stop showing only ${fieldLabel(name)}: ${said(name, value)}`} onClick={() => widen(name)}>
              {fieldLabel(name)}: {said(name, value)} <span aria-hidden="true">×</span>
            </button>
          ))}
        </p>
      )}
      <p class="dw-unseen" role="status">
        {list.busy ? "" : `${f.total} ${f.total === 1 ? "page" : "pages"}`}
      </p>
      <div aria-busy={list.busy} class={list.busy ? "dw-stale-view" : undefined}>
        {f.total === 0 && !f.groups ? (
          <p class="dw-muted">{on.length ? "No page here is so." : `No page here yet${f.others ? " that's for everyone" : ""}.`}</p>
        ) : f.groups ? (
          <Board collection={collection} view={f.view!} rows={f.pages} groups={f.groups} navigate={navigate} tableHref={(option) => go({ group: null, where: { ...view.where, [f.view!.group!]: option } })} />
        ) : (
          <Table collection={collection} view={f.view!} rows={f.pages} navigate={navigate} sortHref={(by) => go({ sort: { by, down: view.sort.by === by && !view.sort.down } })} />
        )}
      </div>
      {!f.groups && f.total > f.pages.length && (
        <p class="dw-muted">
          The first {f.pages.length} of {f.total}.{" "}
          {f.pages.length < ALL && (
            <button type="button" class="secondary" disabled={list.busy} onClick={() => list.ask({ ...list.args, limit: ALL })}>
              Show {f.total > ALL ? `the first ${ALL}` : `all ${f.total}`}
            </button>
          )}
        </p>
      )}
      <Others n={f.others} one="Another page or folder is here" many="more pages and folders are here" onShow={() => list.ask({ ...list.args, all: true })} />
      {Boolean(list.error) && <ErrorNotice error={list.error} />}
      {more}
    </>
  );
}
