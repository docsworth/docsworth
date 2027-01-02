import { createHash } from "node:crypto";
import { z } from "zod";
import { canSee, type Identity } from "./acl.js";
import { type Author, AuthorSchema, authorOf, nameOf, sameAuthor } from "./comments.js";
import { parseDate } from "./duration.js";
import type { Page } from "./repo.js";
import { ACL_INTERNAL, ID_RE } from "./schema.js";

// Who followed a page's steps, and it worked (docs/format-spec.md, "Followed pages"): one small file per page, beside the
// comments, on the branch only Docsworth writes, or in local mode in the folder. "Didn't work" is a comment
// that reports a problem; this is the other answer, and it takes no words: who, on which day, and which text of the page.
//
// It's for people, beside the page and beside Verify. It verifies nothing: no number of these makes a page canonical, renews
// its date, or changes what an agent is told.

/** In the comments branch, beside `pages/`. An older Docsworth, which knows nothing of it, never looks there. */
export const FOLLOWED_DIR = "followed";
export const followedPath = (id: string) => `${FOLLOWED_DIR}/${id}.json`;
/** The most a page's file keeps: the newest. */
export const MARKS_MAX = 20;
/** A file past this isn't read. */
export const FOLLOWED_READ_MAX = 64 * 1024;

const DAY = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => parseDate(s) !== null);
// Made when first asked for: comments.js and this one are in one import cycle (through writes.js), so either may load first.
const schemas = () => (made ??= build());
let made: ReturnType<typeof build> | undefined;
const build = () => {
  const mark = z.strictObject({
    by: AuthorSchema,
    /** The day, in UTC. */
    on: DAY,
    /** The page's text they followed, its frontmatter aside, by its SHA-256: a verify or a new label is no other text. */
    text: z.string().regex(/^[0-9a-f]{64}$/),
    /** The page's audience then. */
    acl: z.string().min(1).max(200),
  });
  return z.strictObject({ format: z.literal(1), id: z.string().regex(ID_RE), followed: z.array(mark).max(MARKS_MAX) });
};

export type FollowedFile = z.infer<ReturnType<typeof build>>;
export type Mark = FollowedFile["followed"][number];

export const noMarks = (id: string): FollowedFile => ({ format: 1, id, followed: [] });
export const serializeFollowed = (f: FollowedFile): string => `${JSON.stringify(f, null, 2)}\n`;

/** A file's bytes, or null: too big, not JSON, another page's, or anything in it missing, extra or malformed. */
export function parseFollowed(bytes: Buffer, pageId: string): FollowedFile | null {
  if (bytes.length > FOLLOWED_READ_MAX) return null;
  try {
    const r = schemas().safeParse(JSON.parse(bytes.toString("utf8")));
    return r.success && r.data.id === pageId ? r.data : null;
  } catch {
    return null;
  }
}

/** What a mark is of: the page's text as it is now, its lines ended one way, as no two checkouts need. Never sent: it would confirm a guess at what redaction takes out. */
export const textOf = (page: Pick<Page, "body">): string => createHash("sha256").update(page.body.replace(/\r\n?/g, "\n")).digest("hex");

/**
 * `file` once `who` has said that they followed `page` as it is now and it worked, on `day`; or, with `undo`, hasn't. A person has one mark for
 * each text of the page: said again, it's that one, of the later day. Null where nothing changes. `by` is who they write as (`authorOf`).
 */
export function marked(file: FollowedFile, page: Pick<Page, "body" | "acl">, by: Author, day: string, undo = false): FollowedFile | null {
  const text = textOf(page);
  const own = (m: Mark) => m.text === text && sameAuthor(m.by, by);
  const had = file.followed.find(own);
  if (undo ? !had : had?.on === day && had.acl === page.acl) return null;
  const rest = file.followed.filter((m) => !own(m));
  // Newest first, so what goes past the limit is the oldest.
  const followed = (undo ? rest : [{ by, on: day, text, acl: page.acl }, ...rest]).sort((a, b) => b.on.localeCompare(a.on)).slice(0, MARKS_MAX);
  return { ...file, followed };
}

/** What a reader is told of a page that someone followed. */
export interface FollowedView {
  /** Of the page's text as it is now: how many people (`more`: that many or more, a file keeping so many), who last, and the day the reader did. `more` goes by what they're shown: it mustn't tell of what they aren't. */
  now?: { people: number; more?: true; last: { by: string; on: string }; mine?: string };
  /** Where nobody has followed it as it is: the last who followed an earlier text. */
  before?: { by: string; on: string };
}

/**
 * `file` as `who` may see it, and as it may be drawn beside the page by itself: marks made while the page was for everyone, or for its
 * audience now, so seeing them adds nothing to what the page does. Null where there are none.
 */
export function viewFollowed(file: FollowedFile, page: Pick<Page, "body" | "acl">, who: Identity): FollowedView | null {
  const text = textOf(page);
  const quiet = (acl: string) => [ACL_INTERNAL, page.acl.toLowerCase()].includes(acl.toLowerCase());
  const seen = file.followed.filter((m) => quiet(m.acl) && canSee(m, who)).sort((a, b) => b.on.localeCompare(a.on));
  const now = seen.filter((m) => m.text === text);
  const me = authorOf(who);
  const last = (m: Mark) => ({ by: nameOf(m.by), on: m.on });
  const mine = me && now.find((m) => sameAuthor(m.by, me));
  if (now.length) return { now: { people: now.length, ...(now.length >= MARKS_MAX ? { more: true as const } : {}), last: last(now[0]!), ...(mine ? { mine: mine.on } : {}) } };
  return seen.length ? { before: last(seen[0]!) } : null;
}
