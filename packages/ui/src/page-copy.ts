import { inFull } from "../../../src/core/from-root.js";
import { titleLine } from "../../../src/core/title-line.js";
import { appPath } from "./base.js";
import type { DraftInput } from "./components/forms.js";
import { CAPTURE_TYPES, type CaptureType, foldersOf } from "./folders.js";
import type { UiReadResponse } from "./types.js";

// What a reader takes from a page: its link, its Markdown, and a copy of it to start a new page
// from. All of it from what the server already sent this reader (ui_page, redacted), never from the
// file, and none of it leaves the browser from here.

/** What `read` and `ui_page` show in place of a link to a page the reader can't see. */
export const RESTRICTED_PLACEHOLDER = "[restricted page]";

/**
 * A page's address, for someone else to open. Built from the page's id, never read from the address
 * bar, so it can't carry what a tab was opened with (a token, an invite) or a query.
 */
export const pageLink = (id: string, origin: string) => `${origin}${appPath(`/p/${encodeURIComponent(id)}`)}`;

/** Whether an address on `hostname` opens on this computer alone: `docsworth serve`'s, in either mode, but not a team server's. */
export const onlyHere = (hostname: string) => hostname === "127.0.0.1" || hostname === "localhost";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

type Text = Pick<UiReadResponse, "title" | "content">;

/** The page's text without the first line that repeats its title, or the blank lines at its start. */
function textOf(page: Text): string {
  const line = titleLine(page.content, page.title);
  return page.content.slice(line?.length ?? 0).replace(/^(?:[ \t]*\r?\n)+/, "");
}

/**
 * A page as Markdown, to paste or to save: its title as a heading, and its text as the reader is
 * shown it. No frontmatter: some of it is kept from some readers, and a file with the page's id and
 * status would read as the page itself wherever it's put.
 */
export const pageMarkdown = (page: Text) => `# ${oneLine(page.title)}\n\n${textOf(page)}`.trimEnd() + "\n";

/** Whether Capture can start from a copy of a page of this type: ADRs are written by hand. */
export const canCopy = (type: string): type is CaptureType => (CAPTURE_TYPES as readonly string[]).includes(type);

/**
 * What Capture opens with for a copy of `page`: a new page, with its text, description, type, owner
 * and audience, in its folder. The type's own place is left to the server (no `dir`) for a page at
 * the knowledge root, where no page can be drafted, and for a service's `index.md`, whose copy gets
 * a folder of its own.
 */
export function copyOf(page: UiReadResponse, knowledgeRoot: string): Partial<DraftInput> {
  const folder = foldersOf(page.path, knowledgeRoot).at(-1)!;
  const ownFolder = page.type === "service" && /^services\/[^/]+$/.test(folder) && page.path.endsWith("/index.md");
  return {
    ...(canCopy(page.type) ? { type: page.type } : {}),
    title: `Copy of ${oneLine(page.title)}`.slice(0, 200),
    owner_team: page.owner_team,
    acl: page.acl,
    ...(folder === "." || ownFolder ? {} : { dir: inFull(knowledgeRoot.replace(/\/+$/, ""), folder) }),
    // One line, as the server takes it: YAML can fold a description over several.
    ...(page.description?.trim() ? { description: oneLine(page.description) } : {}),
    links_from: page.path,
    // The editor's line endings, so opening the form isn't a change to it.
    body: textOf(page).replace(/\r\n?/g, "\n"),
  };
}
