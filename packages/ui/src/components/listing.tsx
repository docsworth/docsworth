import type { ComponentChildren } from "preact";
import { folderHref } from "../folders.js";
import type { PagesIndex, PageType } from "../types.js";
import { CitableBadge, Link, type Navigate, SlaBadge } from "./basics.js";
import { Choice, type Filters, MoreChoices, plain } from "./filters.js";

// The index of every visible page (`/pages`): filters kept in the URL, and a table. Titles are
// text nodes.

export interface PagesFilter {
  type: PageType | "";
  team: string;
  /** An `applies_to` value, exactly. */
  label: string;
  status: string;
  sort: "title" | "changed" | "due";
  path: string;
}

const TYPES: PageType[] = ["runbook", "service", "guide", "policy", "adr"];
const STATUSES: [string, string][] = [
  ["", "Any status"],
  ["canonical", "Canonical"],
  ["draft", "Draft"],
  ["deprecated", "Retired"],
  ["overdue", "Past review date"],
  ["due_soon", "Due for review soon"],
];
const SORTS: [PagesFilter["sort"], string][] = [
  ["title", "Title"],
  ["changed", "Last changed"],
  ["due", "Review date"],
];

/** The URL of the index with `f`'s filters, leaving out the defaults. */
export function pagesHref(f: Partial<PagesFilter>): string {
  const q = new URLSearchParams();
  if (f.type) q.set("type", f.type);
  if (f.team) q.set("team", f.team);
  if (f.label) q.set("label", f.label);
  if (f.status) q.set("status", f.status);
  if (f.sort && f.sort !== "title") q.set("sort", f.sort);
  if (f.path) q.set("path", f.path);
  const s = q.toString();
  return s ? `/pages?${s}` : "/pages";
}

/** `above`: what the host puts between the filters and the pages. */
export function PagesTable({ index, filter, offered, navigate, onShowAll, limited, above }: { index: PagesIndex; filter: PagesFilter; offered: Filters; navigate: Navigate; onShowAll: () => void; limited: boolean; above?: ComponentChildren }) {
  const set = (change: Partial<PagesFilter>) => navigate(pagesHref({ ...filter, ...change }));
  return (
    <>
      <form class="dw-filters dw-index-filters" onSubmit={(e) => e.preventDefault()} aria-label="Filters">
        <label>
          <span>Type</span>
          <select value={filter.type} onChange={(e) => set({ type: e.currentTarget.value as PageType | "" })}>
            <option value="">Any type</option>
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Team</span>
          <select value={filter.team} onChange={(e) => set({ team: e.currentTarget.value })}>
            <option value="">Any team</option>
            {index.teams.map((t) => (
              <option key={t.team} value={t.team}>
                {t.team} ({t.pages})
              </option>
            ))}
          </select>
        </label>
        {(offered.labels.length > 0 || offered.others.labels > 0 || filter.label) && (
          <label>
            <span>Label</span>
            <Choice any="Any label" value={filter.label} options={plain(offered.labels.map((l) => l.label))} onChange={(label) => set({ label })} />
          </label>
        )}
        <label>
          <span>Status</span>
          <select value={filter.status} onChange={(e) => set({ status: e.currentTarget.value })}>
            {STATUSES.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Sort by</span>
          <select value={filter.sort} onChange={(e) => set({ sort: e.currentTarget.value as PagesFilter["sort"] })}>
            {SORTS.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </form>
      {offered.others.labels > 0 && (
        <p>
          <MoreChoices count={offered.others.labels} one="label" many="labels" onShow={offered.showAll} />
        </p>
      )}
      {filter.path && (
        <p class="dw-muted">
          In <code>{filter.path}</code>.{" "}
          <Link href={folderHref(filter.path)} navigate={navigate}>
            The folder's page
          </Link>
          {" · "}
          <Link href={pagesHref({ ...filter, path: "" })} navigate={navigate}>
            Every folder
          </Link>
        </p>
      )}
      {above}
      {index.pages.length === 0 ? (
        <p class="dw-muted">No page you can see matches.</p>
      ) : (
        <div class="dw-scroll">
          <table class="dw-table dw-index">
            <thead>
              <tr>
                <th scope="col">Page</th>
                <th scope="col">Type</th>
                <th scope="col">Team</th>
                <th scope="col">State</th>
                <th scope="col">Changed</th>
                <th scope="col">Review due</th>
              </tr>
            </thead>
            <tbody>
              {index.pages.map((p) => (
                <tr key={p.id}>
                  <td>
                    <Link href={`/p/${encodeURIComponent(p.id)}`} navigate={navigate}>
                      {p.title}
                    </Link>
                  </td>
                  <td>{p.type}</td>
                  <td>
                    <Link href={`/t/${encodeURIComponent(p.owner_team)}`} navigate={navigate}>
                      {p.owner_team}
                    </Link>
                  </td>
                  <td class="dw-index-state">
                    <CitableBadge page={p} /> <SlaBadge state={p.sla_state} due={p.due} />
                  </td>
                  <td class="dw-num">{p.changed ?? "—"}</td>
                  <td class="dw-num">{p.due ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {limited && index.total > index.pages.length && (
        <p class="dw-muted">
          The first {index.pages.length} of {index.total}.{" "}
          <button type="button" class="secondary" onClick={onShowAll}>
            Show all {index.total}
          </button>
        </p>
      )}
      {index.changed_why && <p class="dw-muted">No change dates: {index.changed_why}.</p>}
    </>
  );
}
