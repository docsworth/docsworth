import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { canSee, type Identity } from "./acl.js";
import { AROUND, type Words, WORDS_MAX } from "./comment-words.js";
import { GUEST_ID, guestLabel } from "./guest.js";
import { mentionsIn } from "./mentions.js";
import { ACL_INTERNAL, ID_RE } from "./schema.js";

// Comments on pages (docs/format-spec.md, "Comments"): one small file per page, on a branch only
// Docsworth writes, never the default branch, or in local mode in the folder. People write and
// read them in the web app. A comment can report a problem with its page (`problem`), and an agent
// can write such a one. No agent is ever sent any: of a page's open reports it's told how many there
// are and since what day (`openProblems`), and nothing else. So nothing here is part of a loaded page
// or repo.
//
// This file holds what a comments file is, what one reader is shown of it (`viewComments`), and
// each change to it (`applyComment`), as functions of their arguments alone. A change finds its
// comment through the reader's view, so what a caller can't see is, to them, not there.

/** The branch comments live on: never a default branch, and not a `DOCSWORTH_BRANCH` (a PR's). */
export const COMMENTS_BRANCH = "docsworth/comments";
export const COMMENTS_FORMAT = 1;
/** The most characters a comment holds, as a browser's `maxlength` counts them. */
export const COMMENT_MAX = 4000;
/** The most an agent's problem report holds: what was tried and what happened, not a log. */
export const REPORT_MAX = 1000;
/** The most comments a page's file holds. Showing one with a link takes about a millisecond of CPU, whoever wrote it. */
export const COMMENTS_MAX = 1000;
/** A page's file past this takes no more text. Resolving and reopening go through up to COMMENTS_MARKS_MAX, and deleting always. */
export const COMMENTS_FILE_MAX = 256 * 1024;
/** A file past this isn't read, so no change is saved that leaves one larger. */
export const COMMENTS_READ_MAX = 512 * 1024;
/** Below it by what marking COMMENTS_MAX comments as deleted takes, a little more each than a letter did. */
export const COMMENTS_MARKS_MAX = COMMENTS_READ_MAX - 32 * 1024;

/** Where a page's comments are on the branch. Ids are lowercase letters, digits and dashes. */
export const commentsPath = (id: string) => `pages/${id}.json`;

const TIME = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/)
  .refine((s) => !Number.isNaN(Date.parse(s)));
const COMMENT_ID = /^[0-9a-f]{16}$/;
export const isCommentId = (s: string) => COMMENT_ID.test(s);

/** Who wrote it: a GitHub account, by login and by the id that stays its own; in local mode, a name; on a team server, a guest too, by name and by an id of theirs. */
export const AuthorSchema = z.union([
  z.strictObject({ login: z.string().min(1).max(100), id: z.number().int().positive() }),
  z.strictObject({ name: z.string().min(1).max(200) }),
  z.strictObject({ name: z.string().min(1).max(200), guest: z.string().regex(GUEST_ID) }),
]);
/** An audience, as a page's `acl` is one. Not checked for shape: one that names no team shows to no one. */
const AUDIENCE = z.string().min(1).max(200);

const CommentSchema = z.strictObject({
  id: z.string().regex(COMMENT_ID),
  /** The thread's first comment, on a reply. Replies are one level deep. */
  reply_to: z.string().regex(COMMENT_ID).optional(),
  by: AuthorSchema,
  at: TIME,
  /** The page's audience when it was written. */
  acl: AUDIENCE,
  text: z.string(),
  edited: TIME.optional(),
  /** A first comment taken back that had replies: its text is gone. */
  deleted: z.literal(true).optional(),
  /** On a first comment: the last time each audience resolved or reopened the thread. */
  resolved: z.array(z.strictObject({ by: AuthorSchema, at: TIME, acl: AUDIENCE, reopened: z.literal(true).optional() })).optional(),
  /** The pages its text named when it was written, and the audience each had then. */
  names: z.array(z.strictObject({ id: z.string().regex(ID_RE), acl: AUDIENCE })).optional(),
  /**
   * On a first comment, the words of the page it's on, as `wordsAt` cuts them (comment-words.ts), and
   * the file they were read in, by its git hash. A reader is never sent these: they may be a hidden
   * link's label. They're sent the same words from their own view of the page, where it has them.
   */
  on: z.strictObject({ version: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/), exact: z.string().min(1).max(WORDS_MAX), before: z.string().max(AROUND), after: z.string().max(AROUND) }).optional(),
  /** On a first comment: it reports a problem with the page, open until the thread is resolved. One taken back reports none. */
  problem: z.literal(true).optional(),
  /** Beside it: an agent wrote it (`report_problem`), for the person it's by. */
  agent: z.literal(true).optional(),
});

const FileSchema = z
  .strictObject({ format: z.literal(COMMENTS_FORMAT), id: z.string().regex(ID_RE), comments: z.array(CommentSchema).max(COMMENTS_MAX) })
  .refine((f) => new Set(f.comments.map((c) => c.id)).size === f.comments.length, "two comments have one id")
  .refine((f) => {
    const first = new Set(f.comments.filter((c) => c.reply_to === undefined).map((c) => c.id));
    return f.comments.every((c) => c.reply_to === undefined || first.has(c.reply_to));
  }, "a reply to no first comment");

export type Author = z.infer<typeof AuthorSchema>;
export type StoredComment = z.infer<typeof CommentSchema>;
export type CommentsFile = z.infer<typeof FileSchema>;
export type NamedPage = NonNullable<StoredComment["names"]>[number];
type Resolution = NonNullable<StoredComment["resolved"]>[number];

/**
 * A comments file's bytes, or null: too big, not JSON, another page's, or anything in it missing,
 * extra or malformed. A field a newer Docsworth added makes it unreadable here, rather than lost by
 * this one's next write.
 */
export function parseComments(bytes: Buffer, pageId: string): CommentsFile | null {
  if (bytes.length > COMMENTS_READ_MAX) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  const r = FileSchema.safeParse(raw);
  return r.success && r.data.id === pageId ? r.data : null;
}

export const serializeComments = (f: CommentsFile): string => `${JSON.stringify(f, null, 2)}\n`;
export const noComments = (id: string): CommentsFile => ({ format: COMMENTS_FORMAT, id, comments: [] });

// ---- What one reader is shown -------------------------------------------------------------------

/** What the view needs of the page, the reader, and the pages as they are now. */
export interface CommentContext {
  page: { id: string; acl: string; owner_team: string };
  who: Identity;
  /** The audience of page `id` now, or null where no page loads with that id: gone, or its file can't be read. */
  audienceNow: (id: string) => string | null;
  /** `text`, a comment on the page, as the reader may be shown it now: null where it names a page they can't see. */
  shown: (text: string) => string | null;
  /** The reader's teams whose pages `text`, as they're shown it, names. */
  teams: (text: string) => string[];
  /** `mentionsIn`, or it asked once of each text. */
  mentions?: (text: string) => ReadonlySet<string>;
  /** Words a comment is on, cut from the page as the reader is shown it; null where it hasn't them. Absent: nobody's asking. */
  find?: (on: Words) => Words | null;
}

/** What a reader is told of the words a thread is on: those words, from their own view of the page; or that they aren't on it, with the commit that left the page as it was, where its history lists one. */
export type OnWords = { words: string; before: string; after: string } | { gone: true; at?: string };

export interface CommentView {
  id: string;
  by: string;
  at: string;
  edited?: string;
  /** Null: it names a page the reader can't see, so none of it is shown. */
  text: string | null;
  deleted?: true;
  /** The reader wrote it. */
  mine: boolean;
  /**
   * What the reader's browser keeps to know it has shown them this (`markOf`). Of the comment, and of
   * when it was last written if it names them: so one edited to name them is new to them again.
   */
  mark: string;
  can_edit: boolean;
  can_delete: boolean;
}

export interface ThreadView extends CommentView {
  /** What the reader saw of the thread: a change to it is refused once this has changed. */
  seen: string;
  open: boolean;
  resolved?: { by: string; at: string };
  /** The words of the page it's on; absent where it's on the whole page. */
  on?: OnWords;
  /** It reports a problem with the page: shown whatever its text, which the reader may not be. */
  problem?: true;
  /** With it: an agent wrote it, for the person it's `by`. */
  agent?: true;
  /** The reader, a guest, can't resolve or reopen it: it's someone else's. */
  locked?: true;
  /** An open one that was resolved once: when it was opened again. */
  open_since?: string;
  replies: CommentView[];
}

export interface CommentsView {
  /** Newest thread first; each one's replies oldest first. */
  threads: ThreadView[];
  /** Comments the reader may see that would taint their tab beyond the page, and threads only a team's resolving or reopening would: left out unless asked for. */
  others: number;
  /** The audiences what's shown carries, for the session's taint: the comments' own, and the pages their text names. */
  audiences: string[];
  /** The versions of the page that threads whose words are gone were made on, by thread: for the server to look for in its history, never to send. Absent where there's none. */
  versions?: Map<string, string>;
}

/** `who` as a comment's reader: on the teams only comments name too. */
export const commentReader = (who: Identity): Identity => (who.commentTeams?.size ? { ...who, teams: new Set([...who.teams, ...who.commentTeams]) } : who);

export const nameOf = (by: Author) => ("guest" in by ? guestLabel(by.name) : "name" in by ? by.name : by.login);
const time = (iso: string) => Date.parse(iso);

/** The author `who` writes as; null where their account's id isn't known, so nothing they wrote could be known as theirs. */
export function authorOf(who: Identity): Author | null {
  if (who.guest) return { name: who.guest.name, guest: who.guest.id };
  if (who.login === null) return null;
  if (who.mode === "local") return { name: who.login };
  const id = who.userId ?? who.accountId;
  return id === undefined ? null : { login: who.login, id };
}

/** Whether both are one person: on GitHub by the account's id, since a login can pass to someone else, and a guest by theirs, since a later one can have the name. */
export function sameAuthor(a: Author, b: Author): boolean {
  if ("guest" in a || "guest" in b) return "guest" in a && "guest" in b && a.guest === b.guest;
  return "name" in a ? "name" in b && a.name === b.name : !("name" in b) && a.id === b.id;
}

/** Whether `who` wrote it. */
function wrote(by: Author, who: Identity): boolean {
  const me = authorOf(who);
  return me !== null && sameAuthor(by, me);
}

/**
 * Whether `text`, a comment as `who` is shown it, names them. Never one longer than Docsworth writes: the
 * lists don't read those (`COMMENT_MAX`), and a mark has to be the same wherever it's given.
 */
export function namesReader(text: string | null, who: Identity, mentions: NonNullable<CommentContext["mentions"]> = mentionsIn): boolean {
  return text !== null && who.login !== null && text.length <= COMMENT_MAX && mentions(text).has(who.login.toLowerCase());
}

/** A comment's mark for a reader, made only of what they're shown. Opaque: beside no id, it doesn't say whether it names them. */
const markOf = (c: StoredComment, named: boolean) => createHash("sha256").update(JSON.stringify([c.id, named ? (c.edited ?? c.at) : null])).digest("hex").slice(0, 16);

/** Whether the reader could see every page it named when it was written, and can see each now: one that's gone, no one can. */
function namesVisible(c: StoredComment, ctx: CommentContext): boolean {
  return (c.names ?? []).every((n) => {
    const now = ctx.audienceNow(n.id);
    return canSee(n, ctx.who) && now !== null && canSee({ acl: now }, ctx.who);
  });
}

/** A first comment's marks, as a reader is shown them. */
const problemOf = (c: StoredComment): Pick<ThreadView, "problem" | "agent"> => (c.problem && !c.deleted ? { problem: true, ...(c.agent ? { agent: true as const } : {}) } : {});

/** Everything of a thread the reader may see, before asking what would taint their tab. */
interface Visible {
  first: StoredComment;
  replies: StoredComment[];
}

/** The threads the reader may see (R9): by each comment's own audience, a reply by its first comment's too. */
function visibleThreads(file: CommentsFile, who: Identity): Visible[] {
  const out: Visible[] = [];
  const under = new Map<string, StoredComment[]>();
  for (const c of file.comments) {
    if (c.reply_to === undefined || !canSee(c, who)) continue;
    const beside = under.get(c.reply_to);
    beside ? beside.push(c) : under.set(c.reply_to, [c]);
  }
  for (const first of file.comments) {
    if (first.reply_to !== undefined || !canSee(first, who)) continue;
    const replies = (under.get(first.id) ?? []).sort((a, b) => time(a.at) - time(b.at));
    // Taken back, with nothing under it this reader can see: "deleted" would say there's a reply they can't.
    if (first.deleted && !replies.length) continue;
    out.push({ first, replies });
  }
  return out;
}

/** The newest resolving or reopening among those `sees` admits, undone by a reply newer than it. */
function stateOf(t: Visible, sees: (acl: string) => boolean): { last: Resolution | null; open: boolean } {
  const last = (t.first.resolved ?? []).filter((r) => sees(r.acl)).reduce<Resolution | null>((a, b) => (a && time(a.at) >= time(b.at) ? a : b), null);
  return { last, open: !last || Boolean(last.reopened) || t.replies.some((r) => time(r.at) > time(last.at)) };
}

/** When an open thread was opened: by its first comment, or after `last`, its newest resolving, by the reopening or the first reply. */
function openedAt(t: Visible, last: Resolution | null): string {
  if (!last) return t.first.at;
  return last.reopened ? last.at : t.replies.find((r) => time(r.at) > time(last.at))!.at;
}

/**
 * The open problem reports on a page whose audience is `acl`, oldest first: what an agent is told the
 * number of, and `docsworth stale` who made them and when. They're those that everyone who can see the
 * page may see, open by what those people did: so the answer is the same for each of them, adds nothing
 * to what the page itself taints with, and doesn't move for a report, a reply or a resolving kept for
 * another audience. No text is looked at, so none can change it or slow it.
 */
export function openProblems(file: CommentsFile, acl: string): StoredComment[] {
  return openReports(file, acl).map((r) => r.report);
}

/** `openProblems`, each with when it was opened: as it was made, or since it was last resolved, by whoever opened it again. */
export function openReports(file: CommentsFile, acl: string): { report: StoredComment; since: string }[] {
  const reader: Identity = { mode: "github", login: null, teams: new Set([acl.toLowerCase()]), repoAccess: true, canWrite: false };
  const sees = (a: string) => canSee({ acl: a }, reader);
  return visibleThreads(file, reader)
    .filter((t) => t.first.problem && !t.first.deleted && stateOf(t, sees).open)
    .map((t) => ({ report: t.first, since: openedAt(t, stateOf(t, sees).last) }))
    .sort((a, b) => time(a.report.at) - time(b.report.at));
}

/**
 * `file` as a list of open threads needs it, for `who`: only what they can see, and without the
 * threads resolved for whoever sees them, since reading a comment has a cost. A thread reopened,
 * answered since, or resolved only for another audience than the page's (`acl`) stays, where they can
 * see that it was. Were the rest counted, how much is left would say that it's there. So does one with a
 * comment written or edited `since` (ms), or resolved since, as they can see.
 */
export function openTo(file: CommentsFile, acl: string, who: Identity, since = Infinity): CommentsFile {
  const everyones = (r: Resolution) => [ACL_INTERNAL, acl.toLowerCase()].includes(r.acl.toLowerCase());
  const threads = visibleThreads(file, who).filter(({ first, replies }) => {
    const marks = (first.resolved ?? []).filter((r) => canSee(r, who));
    if ([...[first, ...replies].map((c) => c.edited ?? c.at), ...marks.map((r) => r.at)].some((at) => time(at) >= since)) return true;
    const answered = replies.length ? time(replies.at(-1)!.at) : 0;
    return marks.some((r) => r.reopened) || !marks.some((r) => everyones(r) && time(r.at) >= answered);
  });
  return { ...file, comments: threads.flatMap((t) => [t.first, ...t.replies]) };
}

/**
 * What a write to the thread sends back, to be refused if the thread has changed: of what the
 * reader may see alone, so nothing hidden changes it, and never the text, so it can't be used to
 * guess what a hidden text says.
 */
function seenOf(t: Visible, who: Identity): string {
  const { last } = stateOf(t, (acl) => canSee({ acl }, who));
  const what = [[t.first, ...t.replies].map((c) => [c.id, c.edited ?? null, c.deleted ?? false]), last ? [last.at, last.reopened ?? false] : null];
  return createHash("sha256").update(JSON.stringify(what)).digest("hex").slice(0, 32);
}

/**
 * What the reader is shown of a page's comments (R9 to R12). Unless `all`, only comments that add
 * nothing to the page's own audience: written for everyone or for that audience, and naming no
 * other team's page; the rest the reader may see are counted in `others`. A first comment left out
 * takes its replies with it.
 */
export function viewComments(file: CommentsFile, ctx: CommentContext, all: boolean): CommentsView {
  const { page, who } = ctx;
  const same = (acl: string) => acl.toLowerCase() === page.acl.toLowerCase();
  const quiet = (acl: string) => acl.toLowerCase() === ACL_INTERNAL || same(acl);
  const audiences = new Set<string>();
  let others = 0;
  const owner = who.teams.has(page.owner_team.toLowerCase());

  /** One comment's view and the teams it taints with, or null where it waits behind the click. */
  const show = (c: StoredComment): CommentView | null => {
    // A guest's words are shown as they wrote them, to whoever can see the pages they linked to. They can't have known of a
    // page hidden from them, and a comment of theirs that went unshown would tell them, or another guest, that one is there.
    const text = c.deleted ? "" : !namesVisible(c, ctx) ? null : "guest" in c.by ? (c.text.length > COMMENT_MAX ? null : c.text) : ctx.shown(c.text);
    // What it carries: its own audience, and those of the pages it names, as they were and are. The
    // text alone would miss one that has moved, whose link now shows as no page's.
    const named = text ? [...ctx.teams(c.text), ...(c.names ?? []).flatMap((n) => [n.acl, ctx.audienceNow(n.id) ?? n.acl])] : [];
    const carries = [c.acl, ...named].map((a) => a.toLowerCase());
    if (!all && !carries.every(quiet)) return null;
    for (const a of carries) if (a !== ACL_INTERNAL) audiences.add(a);
    const mine = wrote(c.by, who);
    return {
      id: c.id,
      by: nameOf(c.by),
      at: c.at,
      ...(c.edited ? { edited: c.edited } : {}),
      text,
      ...(c.deleted ? { deleted: true as const } : {}),
      mine,
      mark: markOf(c, namesReader(text, who, ctx.mentions)),
      // Its author's, while the page's audience is the one it was written for: an edit once it has
      // narrowed would reach the wider audience it was first written for, if the page widens again.
      can_edit: mine && !c.deleted && text !== null && same(c.acl),
      can_delete: !c.deleted && (mine || owner),
    };
  };

  const versions = new Map<string, string>();
  const onOf = ({ id, on, deleted }: StoredComment): { on?: OnWords } => {
    if (!on || deleted || !ctx.find) return {};
    const theirs = ctx.find(on);
    if (theirs) return { on: { words: theirs.exact, before: theirs.before, after: theirs.after } };
    versions.set(id, on.version);
    return { on: { gone: true } };
  };

  const threads: ThreadView[] = [];
  for (const t of visibleThreads(file, who)) {
    const first = show(t.first);
    if (!first) {
      others += 1 + t.replies.length;
      continue;
    }
    const replies = t.replies.map((c) => ({ c, view: show(c) }));
    const shown = replies.filter((r) => r.view !== null);
    others += replies.length - shown.length;
    // As `visibleThreads` leaves one out: "deleted" alone, here with its replies behind the click.
    if (first.deleted && !shown.length) continue;
    const drawn = { first: t.first, replies: shown.map((r) => r.c) };
    const { last, open } = stateOf(drawn, (acl) => canSee({ acl }, who) && (all || quiet(acl)));
    // Resolved or reopened for a team since: that waits too, and where no comment does, counts as one.
    if (shown.length === replies.length && stateOf(drawn, (acl) => canSee({ acl }, who)).open !== open) others++;
    // What a resolution says is its audience's, as a comment is.
    if (last && last.acl.toLowerCase() !== ACL_INTERNAL) audiences.add(last.acl.toLowerCase());
    threads.push({ ...first, seen: seenOf(t, who), open, ...(last && !open ? { resolved: { by: nameOf(last.by), at: last.at } } : {}), ...(last && open ? { open_since: openedAt(drawn, last) } : {}), ...onOf(t.first), ...problemOf(t.first), ...(who.guest && !first.mine ? { locked: true as const } : {}), replies: shown.map((r) => r.view!) });
  }
  threads.sort((a, b) => time(b.at) - time(a.at));
  return { threads, others, audiences: [...audiences].sort(), ...(versions.size ? { versions } : {}) };
}

// ---- Changing it --------------------------------------------------------------------------------

export const COMMENT_ACTIONS = ["add", "edit", "delete", "resolve", "reopen"] as const;
export type CommentChange =
  | { action: "add"; text: string; names: NamedPage[]; reply_to?: string; on?: StoredComment["on"]; problem?: true; agent?: true }
  | { action: "edit"; comment: string; seen: string; text: string; names: NamedPage[] }
  | { action: "delete" | "resolve" | "reopen"; comment: string; seen: string };

export type CommentRefusal = "not_found" | "forbidden" | "changed" | "invalid";
export class CommentError extends Error {
  constructor(
    readonly why: CommentRefusal,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The time of a change to a thread: now, or just after the newest time in what the caller can see of
 * it. Each person's own computer stamps their changes, and one that's slow would put a reply before
 * the resolution it answers. A hidden comment's time isn't followed, or it would show.
 */
function stamp(t: Visible | undefined, who: Identity, now: Date): string {
  const seen = t ? [t.first, ...t.replies].flatMap((c) => [c.at, c.edited, ...(c.resolved ?? []).filter((r) => canSee(r, who)).map((r) => r.at)]) : [];
  const at = Math.max(now.getTime(), ...seen.filter((x) => x !== undefined).map((x) => time(x) + 1));
  const iso = new Date(at).toISOString();
  // Past the year 9999 (a forged time) it isn't one this format reads.
  return TIME.safeParse(iso).success ? iso : now.toISOString();
}

/**
 * `file` with one change by `ctx.who`, and the comment it was to. Everything about the comment is
 * checked on this file, as the caller sees it: a comment they can't see is one that isn't there.
 * Then whose it is; then, for a change to a thread, that it's as they saw it. Throws CommentError.
 *
 * Agents call twice. So a report from one that says what an open one by the same person says already
 * changes nothing: `first` is that one, and `comment` its id.
 */
export function applyComment(file: CommentsFile, change: CommentChange, ctx: CommentContext, now: Date): { file: CommentsFile; comment: string; first?: StoredComment } {
  const { page, who } = ctx;
  const by = authorOf(who);
  if (!by) throw new CommentError("forbidden", "GitHub didn't say which account this is, so it can't comment");
  // All the caller may see, whatever waits behind a click: `seen` is of that too.
  const { threads } = viewComments(file, ctx, true);
  const visible = visibleThreads(file, who);
  const timeIn = (thread: string | undefined) => stamp(visible.find((t) => t.first.id === thread), who, now);
  const missing = () => new CommentError("not_found", "no such comment on this page; it may have been deleted");
  const put = (comments: StoredComment[]): CommentsFile => ({ ...file, comments });
  const replace = (id: string, f: (c: StoredComment) => StoredComment) => put(file.comments.map((c) => (c.id === id ? f(c) : c)));
  const withText = (text: string, names: NamedPage[]) => ({ text, ...(names.length ? { names } : {}) });

  if (change.action === "add") {
    if (change.reply_to !== undefined && !threads.some((t) => t.id === change.reply_to)) throw missing();
    const first = change.agent && openProblems(file, page.acl).find((c) => c.text === change.text && wrote(c.by, who));
    if (first) return { file, comment: first.id, first };
    const id = randomBytes(8).toString("hex");
    const added = put([...file.comments, { id, ...(change.reply_to === undefined ? {} : { reply_to: change.reply_to }), by, at: timeIn(change.reply_to), acl: page.acl, ...withText(change.text, change.names), ...(change.on ? { on: change.on } : {}), ...(change.problem ? { problem: true as const } : {}), ...(change.agent ? { agent: true as const } : {}) }]);
    return { file: withinLimit(added), comment: id };
  }

  const thread = threads.find((t) => t.id === change.comment || t.replies.some((r) => r.id === change.comment));
  const view = thread && (thread.id === change.comment ? thread : thread.replies.find((r) => r.id === change.comment));
  if (!thread || !view) throw missing();
  if (view.deleted && (change.action === "edit" || change.action === "delete")) throw missing();
  const stored = file.comments.find((c) => c.id === view.id)!;
  const isFirst = view === thread;
  const at = timeIn(thread.id);
  const unchanged = () => {
    if (thread.seen !== change.seen) throw new CommentError("changed", "this thread has changed since you saw it; look at it again, then try once more");
  };

  switch (change.action) {
    case "edit": {
      if (!view.can_edit) throw new CommentError("forbidden", view.mine && view.text === null ? "this comment names a page you can't see now, so it can't be edited; delete it and write another" : view.mine ? "this comment can't be edited now: the page's audience has changed since it was written; delete it and write another" : "only its author can edit a comment");
      unchanged();
      const { names: _old, ...rest } = stored;
      const edited = replace(view.id, () => ({ ...rest, ...withText(change.text, change.names), edited: at }));
      // One that leaves the file no larger goes through however full it is.
      return { file: sizeOf(edited) > sizeOf(file) ? withinLimit(edited) : readable(edited), comment: view.id };
    }
    case "delete": {
      if (!view.can_delete) throw new CommentError("forbidden", "only its author, or someone on the page's owning team, can delete a comment");
      unchanged();
      const replies = file.comments.some((c) => c.reply_to === view.id);
      if (isFirst && replies) {
        const { names: _names, on: _on, edited: _edited, problem: _problem, agent: _agent, ...rest } = stored;
        return { file: readable(replace(view.id, () => ({ ...rest, text: "", deleted: true }))), comment: view.id };
      }
      const left = file.comments.filter((c) => c.id !== view.id);
      // A first comment already taken back goes with its last reply.
      const bare = new Set(left.filter((c) => c.deleted && !left.some((r) => r.reply_to === c.id)).map((c) => c.id));
      return { file: readable(put(left.filter((c) => !bare.has(c.id)))), comment: view.id };
    }
    case "resolve":
    case "reopen": {
      if (!isFirst) throw new CommentError("invalid", "a thread is resolved by its first comment, not a reply");
      if (thread.locked) throw new CommentError("forbidden", "a guest resolves and reopens the threads they started; the others are for the people who look after the page");
      unchanged();
      const reopened = change.action === "reopen";
      // One entry an audience: this one's replaces its last, and no other's.
      const kept = (stored.resolved ?? []).filter((r) => r.acl.toLowerCase() !== page.acl.toLowerCase());
      const next = replace(view.id, (c) => ({ ...c, resolved: [...kept, { by, at, acl: page.acl, ...(reopened ? { reopened: true as const } : {}) }] }));
      return { file: withinLimit(next, COMMENTS_MARKS_MAX), comment: view.id };
    }
  }
}

/** In bytes, as a reader measures it: a character may be up to four. */
const sizeOf = (file: CommentsFile) => Buffer.byteLength(serializeComments(file));

/** Only one filled by hand can fail this: saved, it couldn't be read again, or made smaller here. */
function readable(file: CommentsFile): CommentsFile {
  if (sizeOf(file) > COMMENTS_READ_MAX) throw new CommentError("invalid", "this page's comments file is too large to save with that change: delete a longer comment, or shorten the file by hand");
  return file;
}
function withinLimit(file: CommentsFile, most = COMMENTS_FILE_MAX): CommentsFile {
  if (sizeOf(file) > most || file.comments.length > COMMENTS_MAX) throw new CommentError("invalid", "this page's comments are full: delete some first");
  return file;
}

/** The audiences a file's comments, and the pages they named, had: what a team server must know its people's teams among. */
export function audiencesOf(file: CommentsFile): Set<string> {
  const out = new Set<string>();
  for (const c of file.comments) for (const acl of [c.acl, ...(c.names ?? []).map((n) => n.acl), ...(c.resolved ?? []).map((r) => r.acl)]) out.add(acl.toLowerCase());
  out.delete(ACL_INTERNAL);
  return out;
}
