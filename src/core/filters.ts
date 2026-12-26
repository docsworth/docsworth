import { posix } from "node:path";
import type { Page } from "./repo.js";

// What the web app's filters offer of a set of pages (`ui_filters`): their labels (`applies_to`), and
// the folders they're in.

/** The longest label offered. */
const MAX_LABEL = 100;
/** Letters, digits, spaces and `: _ . + # @ / -`: no character a link, an escape or an HTML tag needs. */
const TAG = /^[\p{L}\p{M}\p{N}:_+#@ -][\p{L}\p{M}\p{N}:_.+#@/ -]*$/u;
/**
 * What names a page without them: a `.md` file (`_md_` renders as `md`), a Notion page's id, or a URL,
 * whose host needs no dot (`http://localhost:3000/keys`) and whose slashes a browser does without
 * (`https:docs/keys`).
 */
const NAMES_A_PAGE = /\._*m_*d|[0-9a-f](?:-?[0-9a-f]){31}|https?:|\/\//i;

/**
 * Can `label` be listed apart from its page? It's free text, so it can name another page, one some
 * reader of the list can't see: `security/rotate-keys.md`, or a URL. Redaction would take that one out
 * only while the page is there, so a label's absence would say that it is. So this reads the label's
 * shape alone, and refuses whatever redaction could read as a page: a link, a URL or a path to a file
 * (a dot and a slash both). `service:payments`, `area/billing` and `node.js` are tags.
 */
export function listedLabel(label: string): boolean {
  return label.length <= MAX_LABEL && TAG.test(label) && !NAMES_A_PAGE.test(label) && !(label.includes(".") && label.includes("/"));
}

/** How many of `pages` carry each label that can be listed, once a page. */
export function labelCounts(pages: Iterable<Page>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const p of pages) for (const l of new Set(p.applies_to)) if (listedLabel(l)) counts.set(l, (counts.get(l) ?? 0) + 1);
  return counts;
}

/** Every folder under the knowledge `root` that one of `pages` is in or below, by its path under the root. */
export function foldersOf(pages: Iterable<Page>, root: string): Set<string> {
  const folders = new Set<string>();
  for (const p of pages)
    for (let dir = posix.dirname(p.path); dir.startsWith(`${root}/`); dir = posix.dirname(dir)) {
      const name = dir.slice(root.length + 1);
      if (folders.has(name)) break; // and its parents with it
      folders.add(name);
    }
  return folders;
}
