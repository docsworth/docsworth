import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren, TargetedEvent, TargetedMouseEvent } from "preact";
import { hashTarget, type Target, titleLine } from "../headings.js";
import { renderMarkdown } from "../markdown.js";
import { type AnyPage, isMirror, type ReadResponse, type SearchResponse } from "../types.js";
import { Link, type Navigate, PageMeta } from "./basics.js";

/**
 * A markdown snippet as plain text: link targets, heading marks, emphasis and code ticks taken
 * out. Only for a `serve` that sends markdown snippets; a current one cuts text for the web
 * app and the panel (search's `snippets: "text"`), and those show as they come.
 */
export function plainSnippet(s: string): string {
  return (
    s
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      // The server cuts a snippet from the markdown wherever 240 characters fall, and marks
      // each cut end with "…" (src/core/search.ts), so a link can be cut too: at the start,
      // after its text began; at the end, in its text or its target. Only an end it marked
      // is read that way, and only a bracket not straight after a word (a[0] is no link).
      // Deliberately a heuristic, for display only: a link written straight after a word
      // (foo[bar](x)) cut at the end stays as markdown, as every snippet showed before; and
      // uncut text ending in a literal "[text…" loses its "[". Neither loses words or shows
      // anything new. Knowing the cuts exactly would need search's answer to change (plain
      // text, or cut offsets), and agents read that answer too.
      .replace(/^…([^[\]]*)\]\([^)\s]*\)/, "…$1")
      .replace(/(^|[^\p{L}\p{N}_\]])!?\[([^\]]*)\]\([^)]*…$/u, "$1$2…")
      .replace(/(^|[^\p{L}\p{N}_\]])!?\[([^\]]*…)$/u, "$1$2")
      .replace(/(^|\s)#{1,6}\s+/g, "$1")
      .replace(/[*_`]+/g, "")
      .replace(/\s+/g, " ")
      .trim()
  );
}

export function SearchBox({ initial = "", onSearch, placeholder = "Search the knowledge base" }: { initial?: string; onSearch: (q: string) => void; placeholder?: string }) {
  const [q, setQ] = useState(initial);
  const submit = (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (q.trim()) onSearch(q.trim());
  };
  return (
    <form class="dw-search" role="search" onSubmit={submit}>
      <input type="search" value={q} placeholder={placeholder} aria-label="Search" onInput={(e) => setQ(e.currentTarget.value)} />
      <button type="submit">Search</button>
    </form>
  );
}

/** Citable results, then what matched but the gate excluded, with why and who owns it. */
/**
 * Search results, citable first, then what matched but can't be cited. `action` adds a control
 * to each (the extension's "Add the capture here").
 */
export function ResultList({ response, navigate, action }: { response: SearchResponse; navigate: Navigate; action?: (page: { id: string; title: string }) => ComponentChildren }) {
  const { results, excluded } = response;
  const asText = response.snippets === "text";
  return (
    <div>
      {results.length === 0 ? (
        <p class="dw-muted">No citable page matched.</p>
      ) : (
        <ul class="dw-results">
          {results.map((r) => (
            <li class="dw-result" key={r.id}>
              <h3>
                <Link href={`/p/${encodeURIComponent(r.id)}`} navigate={navigate}>
                  {r.title}
                </Link>
              </h3>
              <PageMeta page={r} navigate={navigate} />
              <p>{asText ? r.snippet : plainSnippet(r.snippet)}</p>
              {action?.(r)}
            </li>
          ))}
        </ul>
      )}
      {excluded.length > 0 && (
        <section aria-label="Excluded">
          <h2>Matched, but not citable</h2>
          {excluded.map((x) => (
            <div class="dw-excluded" key={x.id}>
              <Link href={`/p/${encodeURIComponent(x.id)}`} navigate={navigate}>
                {x.title}
              </Link>{" "}
              <span class="dw-muted">· {x.reason}</span>
              {action && <div>{action(x)}</div>}
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

/**
 * `el`, or the nearest box around it, that scrolls by itself (an edit or capture preview's), if
 * any: whether or not its content overflows it now, since a page that fits needs no scroll at
 * all. A box with any overflow but `visible` on either axis reads the same (`overflow-x` alone
 * makes `overflow-y` compute to `auto`); neither the Prose's root nor the previews' section is one.
 */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let box: HTMLElement | null = el; box && box !== document.body; box = box.parentElement) {
    const { overflowY } = getComputedStyle(box);
    if (overflowY === "auto" || overflowY === "scroll") return box;
  }
  return null;
}

/**
 * Scrolls `root`'s heading with id `fragment` into view, found by comparing ids (no selector is
 * built from page text). With no such heading, `""` and `top` (in any case) go to the top, as a
 * browser's fragment navigation does. Anything else stays put. `focus` moves focus to the heading
 * too, as a browser does for a link within the page. A Prose on its own (`standalone`, a preview)
 * scrolls only the box it sits in, never the page around it; only with no such box at all does it
 * fall back to `scrollIntoView`.
 */
function scrollToFragment(root: HTMLElement, fragment: string, focus: boolean, standalone = false): void {
  const id = `dw-h-${fragment}`;
  const heading = fragment === "" ? undefined : [...root.querySelectorAll<HTMLElement>("h2[id], h3[id], h4[id], h5[id], h6[id]")].find((h) => h.id === id);
  const box = standalone ? scrollerOf(root) : null;
  if (heading) {
    // From the top of the box's scrolling area (inside its border), less the heading's scroll margin.
    if (box) box.scrollTop += heading.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientTop - (parseFloat(getComputedStyle(heading).scrollMarginTop) || 0);
    else heading.scrollIntoView();
    if (focus) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  } else if (fragment === "" || fragment.toLowerCase() === "top") {
    if (box) box.scrollTop = 0;
    else if (standalone) root.scrollIntoView();
    else scrollTo(0, 0);
  }
}

/**
 * Page markdown rendered safely (markdown.ts), the one way the app shows page text. Links to
 * other visible pages route inside the app: `pageIds` maps their repo paths to ids, relative to
 * `pagePath` ("" for a page with no repo path, whose relative links are then text).
 *
 * Hosted (given a `target`, null included), a link within the page goes to `navigate`, and the
 * host sets the target; Prose scrolls to each target once, then calls `onTargetSettled`, found or
 * not. Standalone (an edit or capture preview), it scrolls within itself and navigates nowhere.
 */
export function Prose(props: {
  markdown: string;
  pagePath: string;
  pageIds: ReadonlyMap<string, string>;
  navigate: Navigate;
  /** Text dropped before `markdown` (the page view's title line), whose headings count first. */
  before?: string;
  hashLinks?: boolean;
  target?: Target | null;
  onTargetSettled?: (key: number) => void;
}) {
  const { markdown, pagePath, pageIds, navigate, before, hashLinks = false, target } = props;
  const html = useMemo(() => renderMarkdown(markdown, { pagePath, pageIds, before, hashLinks }), [markdown, pagePath, pageIds, before, hashLinks]);
  const box = useRef<HTMLDivElement>(null);
  // Once per target, after its HTML is in place.
  useLayoutEffect(() => {
    if (!target || !box.current) return;
    scrollToFragment(box.current, target.fragment, target.focus === true);
    props.onTargetSettled?.(target.key);
  }, [target?.key]);
  // In-app links are rendered as plain anchors; route them without a reload.
  const onClick = (e: TargetedMouseEvent<HTMLDivElement>) => {
    const a = (e.target as Element | null)?.closest?.("a");
    const href = a?.getAttribute("href");
    if (!href || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (href.startsWith("/p/")) {
      e.preventDefault();
      navigate(href);
    } else if (href.startsWith("#")) {
      e.preventDefault();
      if (target !== undefined) navigate(href);
      else {
        const fragment = hashTarget(href);
        if (fragment !== null) scrollToFragment(e.currentTarget, fragment, true, true);
      }
    }
  };
  return <div class="dw-prose" ref={box} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

const NO_IDS: ReadonlyMap<string, string> = new Map();

/** Where a page's file is, and when it's reviewed: what a person checks before changing it. */
export function PageDetails({ page, repo }: { page: Pick<ReadResponse, "path" | "review_every" | "due">; repo: string | null }) {
  const encode = (p: string) => p.split("/").map(encodeURIComponent).join("/");
  return (
    <dl class="dw-details">
      <div>
        <dt>File</dt>
        <dd>
          <code>{page.path}</code>
          {repo && (
            <>
              {" · "}
              <a href={`https://github.com/${encode(repo)}/blob/HEAD/${encode(page.path)}`} target="_blank" rel="noopener noreferrer">
                on GitHub
              </a>
            </>
          )}
        </dd>
      </div>
      <div>
        <dt>Review</dt>
        <dd>
          every {page.review_every}
          {page.due ? `, next due ${page.due}` : ""}
        </dd>
      </div>
    </dl>
  );
}

/**
 * A page as `read` returns it, rendered safely (markdown.ts). Links to other visible pages
 * route inside the app; `pageIds` maps their repo paths to ids. A host that scrolls passes
 * `target` (see Prose); the view takes only a target for this page, since the page being left
 * renders once more before the next one loads.
 */
export function PageView(props: {
  page: AnyPage;
  pageIds: ReadonlyMap<string, string>;
  navigate: Navigate;
  children?: ComponentChildren;
  hashLinks?: boolean;
  target?: Target | null;
  onTargetSettled?: (key: number) => void;
}) {
  const { page, pageIds, navigate, children, target } = props;
  // Pages usually open with "# <title>", which the view already shows above the meta. Its
  // heading still counts toward the ids after it, as in Docusaurus.
  const line = titleLine(page.content, page.title);
  const body = line === null ? page.content : page.content.slice(line.length);
  const mine = target === undefined ? undefined : target?.page === page.id ? target : null;
  return (
    <article class="dw-page">
      <h1>{page.title}</h1>
      {isMirror(page) ? (
        <div class="dw-meta">
          <span class="dw-badge warn">mirrored</span>
          <span>{page.source === "confluence" ? "Confluence" : "Notion"} · {page.space}</span>
          {page.owner_team && <span>labelled for {page.owner_team}</span>}
          {/^https?:\/\//i.test(page.source_url) && (
            <a href={page.source_url} target="_blank" rel="noopener noreferrer">
              the original
            </a>
          )}
        </div>
      ) : (
        <PageMeta page={page} navigate={navigate} />
      )}
      {page.gate_reason && <div class="dw-note">Agents won't cite this page: {page.gate_reason}.</div>}
      {page.acl !== "internal" && <div class="dw-note">Docsworth shows this page only to the {page.acl} team.</div>}
      {children}
      {/* A mirrored page has no repo path: none of its relative links is an app route. */}
      <Prose
        markdown={body}
        pagePath={isMirror(page) ? "" : page.path}
        pageIds={isMirror(page) ? NO_IDS : pageIds}
        navigate={navigate}
        before={line ?? undefined}
        hashLinks={props.hashLinks}
        target={mine}
        onTargetSettled={props.onTargetSettled}
      />
    </article>
  );
}
