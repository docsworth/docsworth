import { useRef, useState } from "preact/hooks";
import type { DocsworthClient } from "../client.js";
import type { PageFilters } from "../types.js";
import { Link, type Navigate } from "./basics.js";
import { useCall } from "./call.js";
import { pagesHref } from "./listing.js";

// What the web app's filters offer (`ui_filters`): labels, folders, and whether git can date the pages.
// A label is page text: it's shown in text nodes and option values, and reaches a URL only encoded.

/** What a view may offer, and how it asks for what only another audience's pages have. */
export interface Filters extends Omit<PageFilters, "changed_why"> {
  /** Git can date the pages, so they can be filtered by when they changed. */
  dated: boolean;
  /** These are every visible page's, asked for by a click; else internal pages' alone, which counts as reading none. */
  all: boolean;
  showAll: () => void;
}

/**
 * `ui_filters` for a view. Until it answers, and where it's refused (a policy, say), nothing is offered.
 * What was offered stays while more is asked for, and if that fails, when `showAll` asks again.
 */
export function useFilters(client: DocsworthClient): Filters {
  const [asks, setAsks] = useState(0);
  const all = asks > 0;
  const { data } = useCall(async () => ({ ...(await client.call<PageFilters>("ui_filters", all ? { all } : {})), all }), `filters:${asks}`);
  const last = useRef(data);
  if (data) last.current = data;
  const shown = last.current;
  return {
    labels: shown?.labels ?? [],
    folders: shown?.folders ?? [],
    others: shown?.others ?? { labels: 0, folders: 0 },
    dated: shown !== undefined && shown.changed_why === undefined,
    all: shown?.all ?? false,
    showAll: () => setAsks((n) => n + 1),
  };
}

/** A filter's select: `any`, then `options` (a value and its text), and the URL's own value where they lack it. */
export function Choice<V extends string>({ name, any, value, options, onChange }: { name?: string; any: string; value: V | ""; options: readonly (readonly [V, string])[]; onChange: (value: V | "") => void }) {
  const all = value === "" || options.some(([v]) => v === value) ? options : [...options, [value, value] as const];
  return (
    <select aria-label={name} value={value} onChange={(e) => onChange(e.currentTarget.value as V | "")}>
      <option value="">{any}</option>
      {all.map(([v, text]) => (
        <option key={v} value={v}>
          {text}
        </option>
      ))}
    </select>
  );
}
/** Values that are their own text. */
export const plain = <V extends string>(values: Iterable<V>): [V, V][] => [...new Set(values)].map((v) => [v, v]);

/** Offers what only pages for a team have: `count` of them, on a click. */
export function MoreChoices({ count, one, many, onShow }: { count: number; one: string; many: string; onShow: () => void }) {
  if (count === 0) return null;
  return (
    <button type="button" class="secondary dw-small" onClick={onShow} title="Only pages for a team's audience have them: showing them counts as reading those pages">
      Show {count} more {count === 1 ? one : many}
    </button>
  );
}

/** How many labels the overview shows. */
const POPULAR = 12;

/** The labels the most pages carry, each linked to its pages: internal pages' unless asked. */
export function PopularLabels({ client, navigate }: { client: DocsworthClient; navigate: Navigate }) {
  const { labels, others, all, showAll } = useFilters(client);
  if (labels.length === 0 && others.labels === 0) return null;
  const top = [...labels].sort((a, b) => b.pages - a.pages || a.label.localeCompare(b.label)).slice(0, POPULAR);
  return (
    <>
      <h2>Popular labels</h2>
      <ul class="dw-labels">
        {top.map(({ label, pages }) => (
          <li key={label}>
            <Link href={pagesHref({ label })} navigate={navigate} label={`${label}: ${pages} ${all ? "" : "internal "}${pages === 1 ? "page" : "pages"}`}>
              {label} <span class="dw-num">{pages}</span>
            </Link>
          </li>
        ))}
      </ul>
      {labels.length > top.length && (
        <p class="dw-muted">
          <Link href="/pages" navigate={navigate}>
            All pages
          </Link>{" "}
          filters by the rest too.
        </p>
      )}
      <MoreChoices count={others.labels} one="label" many="labels" onShow={showAll} />
    </>
  );
}
