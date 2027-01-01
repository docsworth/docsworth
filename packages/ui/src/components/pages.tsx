import { Fragment } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren, TargetedEvent, TargetedMouseEvent } from "preact";
import { downloadAttachment, drawAttachments, type LoadAttachment } from "../attachments.js";
import { appPath, stripBase } from "../base.js";
import { hashTarget, type Target, titleLine } from "../headings.js";
import { renderMarkdown } from "../markdown.js";
import { addFilters, filterRows, watchWidths } from "../table-filter.js";
import { addSorting, printInPageOrder, sortBy } from "../table-sort.js";
import { type AnyPage, isMirror, type PageStatus, type ReplacedBy, type SearchResponse, type UiReadResponse } from "../types.js";
import { ErrorNotice, Link, type Navigate, PageMeta } from "./basics.js";
import { FieldList } from "./fields.js";
import { FullSize, withdraw } from "./full-size.js";
import { Others } from "./personal.js";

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
    // The collapsible sections around it, opened: a closed one shows no heading to scroll to.
    for (let fold = heading.closest("details"); fold; fold = fold.parentElement!.closest("details")) fold.open = true;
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

/** A heading of the rendered page, for its contents: the id without `dw-h-`, its text, and its level. */
export interface PageHeading {
  id: string;
  text: string;
  level: 2 | 3;
}

/** The rendered page's h2 and h3 with ids, read as text (never HTML). */
export function headingsIn(root: HTMLElement): PageHeading[] {
  return [...root.querySelectorAll<HTMLElement>("h2[id], h3[id]")]
    .filter((h) => h.id.startsWith("dw-h-"))
    .map((h) => ({ id: h.id.slice(5), text: (h.textContent ?? "").trim(), level: h.tagName === "H2" ? 2 : 3 }));
}

/**
 * The page view's tools, added to the rendered page: a copy button on each code block, a sort button in
 * each table's headers, a field to filter a long table's rows, and an "Edit section" link beside each h2 and h3 to `sectionEdit(heading id)`.
 * All are labelled by `aria-label` and drawn by CSS, so the page's text stays as it is.
 */
function addTools(root: HTMLElement, sectionEdit: ((id: string) => string | null) | undefined): void {
  for (const pre of root.querySelectorAll("pre")) {
    if (pre.querySelector(":scope > .dw-copy")) continue;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "dw-copy";
    copy.setAttribute("aria-label", "Copy code");
    pre.prepend(copy);
  }
  addSorting(root);
  addFilters(root);
  if (!sectionEdit) return;
  for (const h of root.querySelectorAll<HTMLElement>("h2[id], h3[id]")) {
    if (!h.id.startsWith("dw-h-") || h.querySelector(":scope > .dw-section-edit")) continue;
    const href = sectionEdit(h.id.slice(5));
    if (!href) continue;
    const a = document.createElement("a");
    a.className = "dw-section-edit";
    a.href = appPath(href);
    a.setAttribute("aria-label", "Edit this section");
    a.title = "Edit this section";
    h.append(a);
  }
}

/** Copies a code block's text, and says so on its button for a moment. */
function copyCode(button: HTMLElement): void {
  const code = button.closest("pre")?.querySelector("code");
  const text = code?.textContent ?? "";
  const done = () => {
    button.dataset.copied = "";
    setTimeout(() => delete button.dataset.copied, 1500);
  };
  void navigator.clipboard?.writeText(text).then(done, () => undefined);
}

/**
 * Page markdown rendered safely (markdown.ts), the one way the app shows page text. Links to
 * other visible pages route inside the app: `pageIds` maps their repo paths to ids, relative to
 * `pagePath` ("" for a page with no repo path, whose relative links are then text).
 *
 * Hosted (given a `target`, null included), a link within the page goes to `navigate`, and the
 * host sets the target; Prose scrolls to each target once, then calls `onTargetSettled`, found or
 * not. Standalone (an edit or capture preview), it scrolls within itself and navigates nowhere,
 * and its collapsible sections start open.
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
  /** The page view's: copy and sort buttons, long tables' filters, images opened full size, and "Edit section" links where this gives an href. */
  codeTools?: boolean;
  sectionEdit?: (id: string) => string | null;
  /** Called with the rendered page, once its HTML is in place (the rail reads its headings). */
  onRendered?: (root: HTMLElement) => void;
  /**
   * The page's own images and attachments, the files under `knowledgeRoot` it links to, drawn
   * from `loadAttachment` (ui_attachment's bytes): images in place, other files as downloads.
   * Without both, an image is a link and an attachment link text, as before.
   */
  knowledgeRoot?: string | null;
  loadAttachment?: LoadAttachment;
}) {
  const { markdown, pagePath, pageIds, navigate, before, hashLinks = false, target, knowledgeRoot } = props;
  const drawing = Boolean(knowledgeRoot && props.loadAttachment);
  // The destinations the marked images and links stand for, by their `data-dw-att` index.
  const { html, found } = useMemo(() => {
    const found: string[] = [];
    const attachments = drawing ? { knowledgeRoot: knowledgeRoot!, found } : undefined;
    return { html: renderMarkdown(markdown, { pagePath, pageIds, before, hashLinks, attachments }), found };
  }, [markdown, pagePath, pageIds, before, hashLinks, knowledgeRoot, drawing]);
  const load = useRef(props.loadAttachment);
  load.current = props.loadAttachment;
  const box = useRef<HTMLDivElement>(null);
  // Once per HTML: the tools go on the nodes it made, and the host reads them after.
  useLayoutEffect(() => {
    if (!box.current) return;
    // A preview shows collapsible sections open: each edit renders it again, which would close
    // the one being written.
    if (target === undefined) for (const fold of box.current.querySelectorAll("details")) fold.open = true;
    if (props.codeTools) addTools(box.current, props.sectionEdit);
    props.onRendered?.(box.current);
  }, [html]);
  // The attachments, after the HTML: again when only a destination changed (`a.png` to `b.png`
  // renders the same HTML, and `found` is new each time the text is rendered), and when their
  // source did (another version of the page, the same text): each image asks anew, so an answer
  // from the source before is dropped.
  useLayoutEffect(() => {
    if (!box.current) return;
    withdraw(box.current);
    if (drawing && found.length) drawAttachments(box.current, found, (src) => load.current!(src));
  }, [html, found, props.loadAttachment]);
  // Once per target, after its HTML is in place.
  useLayoutEffect(() => {
    if (!target || !box.current) return;
    scrollToFragment(box.current, target.fragment, target.focus === true);
    props.onTargetSettled?.(target.key);
  }, [target?.key]);
  useEffect(() => (props.codeTools ? printInPageOrder(box.current!) : undefined), [props.codeTools]);
  useLayoutEffect(() => (props.codeTools ? watchWidths(box.current!) : undefined), [html]);
  // How many rows a filter leaves out, for a screen reader: said from outside the page's own text.
  const [rows, setRows] = useState("");
  // In-app links are rendered as plain anchors; route them without a reload.
  const onClick = (e: TargetedMouseEvent<HTMLDivElement>) => {
    const copy = (e.target as Element | null)?.closest?.(".dw-copy");
    if (copy) return copyCode(copy as HTMLElement);
    const sort = (e.target as Element | null)?.closest?.(".dw-sort");
    if (sort) return sortBy(sort);
    // An attachment link (its href is `#`): the file saved, never opened from page text.
    const file = (e.target as Element | null)?.closest?.("a[data-dw-att]");
    if (file) {
      e.preventDefault();
      const src = found[Number(file.getAttribute("data-dw-att"))];
      if (src !== undefined && load.current) void downloadAttachment(src, load.current).then((ok) => file.classList.toggle("dw-attachment-missing", !ok));
      return;
    }
    const a = (e.target as Element | null)?.closest?.("a");
    const href = a?.getAttribute("href");
    if (!href || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    // A page's link is under the app's base (`/r/<name>/p/…` on the login service): routed here,
    // as at the root, rather than loading the app again.
    if (stripBase(href).startsWith("/p/")) {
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
  return (
    <>
      <div
        class="dw-prose"
        ref={box}
        onClick={onClick}
        onInput={(e) => {
          const field = (e.target as Element | null)?.closest?.<HTMLInputElement>(".dw-table-filter > input");
          if (field) setRows(filterRows(field));
        }}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {props.codeTools && (
        <p class="dw-unseen" role="status">
          {rows}
        </p>
      )}
      {props.codeTools && <FullSize root={box} />}
    </>
  );
}

const NO_IDS: ReadonlyMap<string, string> = new Map();

/** What replaced a page, or, of a retired one, that nothing did. `showAll` asks for those the page's own answer only counts. */
function Replacements({ status, by, navigate, showAll }: { status: PageStatus; by: ReplacedBy; navigate: Navigate; showAll?: () => Promise<ReplacedBy | undefined> }) {
  const [all, setAll] = useState<ReplacedBy>();
  const [error, setError] = useState<unknown>();
  const { pages, others } = all ?? by;
  const show = async () => {
    try {
      setAll(await showAll?.());
      setError(undefined);
    } catch (e) {
      setError(e);
    }
  };
  // "You can see": a page they can't see is never hinted at, and this is so whether there's one or not.
  if (!pages.length && !others) return status === "deprecated" ? <div class="dw-note">Retired. No page you can see says that it replaces this one.</div> : null;
  return (
    <div class="dw-note dw-replaced">
      {pages.length > 0 && (
        <>
          Replaced by{" "}
          {pages.map((p, i) => (
            <Fragment key={p.id}>
              {i > 0 && (i === pages.length - 1 ? " and " : ", ")}
              <Link href={`/p/${encodeURIComponent(p.id)}`} navigate={navigate}>
                {p.title}
              </Link>
            </Fragment>
          ))}
          .{status === "canonical" && " This page isn't retired yet."}
        </>
      )}
      {showAll && <Others n={others} one="Another page replaces this one" many="more pages replace this one" onShow={() => void show()} />}
      {error !== undefined && <ErrorNotice error={error} />}
    </div>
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
  /** The web app's: copy buttons, "Edit section" links (a repo page only), and the rendered page for the rail. */
  codeTools?: boolean;
  sectionEdit?: (id: string) => string | null;
  onRendered?: (root: HTMLElement) => void;
  /** Shown before the title (the web app's breadcrumbs). */
  above?: ComponentChildren;
  /** Shown beside the title (the web app's page actions). */
  tools?: ComponentChildren;
  /** Shown under the page's facts, less than its verified date (the web app's byline). */
  byline?: ComponentChildren;
  /**
   * Shown under the page's status notice (the web app's Verify, on a draft). In a block of its own,
   * in the same place whether a notice shows or not, so what it holds isn't remounted when the
   * notice goes: a verify that makes the page canonical keeps its result.
   */
  statusAction?: ComponentChildren;
  /** The page's images and attachments (see Prose): a repo page's only. */
  knowledgeRoot?: string | null;
  loadAttachment?: LoadAttachment;
  /** Local mode, a change waiting on the page: a host that can show the change says whether it does, and toggles it. */
  changeShown?: boolean;
  onToggleChange?: () => void;
  /** Asks for every page that replaces this one, those of other audiences too, which counts as reading them. */
  allReplacements?: () => Promise<ReplacedBy | undefined>;
}) {
  const { page, pageIds, navigate, children, target } = props;
  const waiting = !isMirror(page) && "verified" in page ? (page as UiReadResponse).verified : undefined;
  const replaced = isMirror(page) ? undefined : (page as UiReadResponse).replaced_by;
  // Pages usually open with "# <title>", which the view already shows above the meta. Its
  // heading still counts toward the ids after it, as in Docusaurus.
  const line = titleLine(page.content, page.title);
  const body = line === null ? page.content : page.content.slice(line.length);
  const mine = target === undefined ? undefined : target?.page === page.id ? target : null;
  return (
    <article class="dw-page">
      {props.above}
      {props.tools ? (
        <div class="dw-title-row">
          <h1>{page.title}</h1>
          {props.tools}
        </div>
      ) : (
        <h1>{page.title}</h1>
      )}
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
      {props.byline}
      {!isMirror(page) && <FieldList page={page as UiReadResponse} />}
      {waiting ? (
        // The file is a draft, which agents don't cite; what they cite is the verified version, if they cite any.
        <div class="dw-note dw-waiting" role="status">
          Changed since it was verified on {waiting.last_verified}.{" "}
          {waiting.citable
            ? `Agents cite the verified version until someone on ${page.owner_team} verifies the change.`
            : `Agents cite neither version until someone on ${page.owner_team} verifies the change (the verified one: ${waiting.gate_reason}).`}
          {props.onToggleChange && (
            <>
              {" "}
              <button type="button" class="secondary dw-small" aria-expanded={Boolean(props.changeShown)} onClick={props.onToggleChange}>
                {props.changeShown ? "Hide the change" : "Show the change"}
              </button>
            </>
          )}
        </div>
      ) : !isMirror(page) && page.changed_since_verified ? (
        <div class="dw-note" role="status">
          Changed since it was verified on {page.last_verified}. Agents still cite it, and are told it changed, until someone on {page.owner_team} verifies it.
        </div>
      ) : (
        page.gate_reason && <div class="dw-note">Agents won't cite this page: {page.gate_reason}.</div>
      )}
      {/* Nothing from a server before 0.10.1, which doesn't say: not that no page replaces it. */}
      {!isMirror(page) && replaced && <Replacements key={page.id} status={page.status} by={replaced} navigate={navigate} showAll={props.allReplacements} />}
      {props.statusAction && <div class="dw-status-action">{props.statusAction}</div>}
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
        codeTools={props.codeTools}
        sectionEdit={isMirror(page) ? undefined : props.sectionEdit}
        onRendered={props.onRendered}
        knowledgeRoot={isMirror(page) ? null : props.knowledgeRoot}
        loadAttachment={isMirror(page) ? undefined : props.loadAttachment}
      />
    </article>
  );
}
