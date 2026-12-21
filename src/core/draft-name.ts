// The names draft_page gives a new page: the title's whole words, numbered when a name is taken.
// Pure, with no imports, so the web app's draft form shows the name the server tries first.
//
// A name read from the title can be aimed at a page the caller can't see, and a number then says
// the plain name is taken. Every caller who can draft can read every id already (push access reads
// the whole repository; a folder is its person's own), so draft_page says it, as a move's "already
// exists" does (docs/security-model.md, New pages).

/** Id prefixes by type, as the example repo uses them. */
export const NEW_PAGE_PREFIX = { runbook: "rb", service: "svc", guide: "guide", policy: "pol" } as const;

/** Lowercase letters and digits, every other run a dash: a page's name from free text (promote's too). */
export function slugify(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "page";
}

/** A drafted page's slug is at most this long: the title's whole words that fit. */
export const DRAFT_SLUG_MAX = 40;

/** Words a cut can leave at the end, which read as a sentence cut off: dropped there. */
const FILLER = new Set(["a", "an", "and", "or", "the", "of", "to", "for", "in", "on", "at", "by", "with"]);

/**
 * A drafted page's slug: the title's words (accents dropped, each other run of non-letters a
 * break), as many whole words as fit in DRAFT_SLUG_MAX, less the filler a cut leaves at the end. A
 * first word longer than that is cut; a title with no word is `page`.
 */
export function draftSlug(title: string): string {
  const words = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (!words.length) return "page";
  const whole = words.join("-");
  if (whole.length <= DRAFT_SLUG_MAX) return whole;
  const kept: string[] = [];
  let length = -1;
  for (const w of words) {
    if (length + 1 + w.length > DRAFT_SLUG_MAX) break;
    kept.push(w);
    length += 1 + w.length;
  }
  if (!kept.length) return words[0]!.slice(0, DRAFT_SLUG_MAX);
  while (kept.length > 1 && FILLER.has(kept.at(-1)!)) kept.pop();
  return kept.join("-");
}

/** How many numbered names a stem gets before draft_page gives up: the stem, then `-2` up to this. */
export const DRAFT_NUMBERS = 20;

/** The n-th name of a stem: the stem itself, then `<stem>-2`, `<stem>-3`, … */
export function numbered(stem: string, n: number): string {
  return n === 1 ? stem : `${stem}-${n}`;
}

/**
 * Only a service in its own directory is an `index.md` (`services/<stem>/index.md`), as the random
 * names always kept it. In the flat layout (`<dir>/<stem>.md`: every other type, and a service given
 * a `dir`), the stem `index` is never taken, so no draft lands where a service's draft could.
 */
export function flatIndex(stem: string, page: { type: string; dir?: string }): boolean {
  return stem === "index" && (page.type !== "service" || page.dir !== undefined);
}

/** `branchName("draft", id, …)`'s shape exactly: the id, a timestamp and a nonce. */
const DRAFT_BRANCH = /^docsworth\/draft\/([a-z0-9][a-z0-9-]*)-\d{8}T\d{6}-[0-9a-f]{6}$/;

/** The id a draft's branch was opened for, or null for any other branch. */
export function draftBranchId(branch: string): string | null {
  return DRAFT_BRANCH.exec(branch)?.[1] ?? null;
}

/** What an id names its file by: the id less a type's prefix, for each prefix it starts with. */
export function stemsOf(id: string): string[] {
  return Object.values(NEW_PAGE_PREFIX)
    .filter((p) => id.startsWith(`${p}-`))
    .map((p) => id.slice(p.length + 1));
}

/**
 * Whether a draft still open, whose id gives one of `stems`, could be at `path`. Its branch says its
 * id, not its directory, so it is at `<dir>/<stem>.md` or, a service in its own directory, at
 * `<dir>/<stem>/index.md`: a flat path is claimed by its file's name, an `index.md` by its
 * directory's (`flatIndex` keeps every other draft off an `index.md`). The same id open in another
 * directory has the same file name, so it's claimed too.
 */
export function claimedByOpenDraft(path: string, stems: ReadonlySet<string>): boolean {
  const parts = path.split("/");
  const file = parts[parts.length - 1]!.replace(/\.md$/, "");
  return file === "index" ? stems.has(parts[parts.length - 2] ?? "") : stems.has(file);
}
