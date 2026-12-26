import { posix } from "node:path";
import { canSee, type Identity, redactLinks, RESTRICTED } from "./acl.js";
import type { CommentContext, NamedPage } from "./comments.js";
import { mentionsIn } from "./mentions.js";
import { pageRoute } from "./links.js";
import { type MirrorPage, redactHiddenLinks } from "./mirror-view.js";
import { decodeText, percentDecoded } from "./references.js";
import type { Page, Repo } from "./repo.js";
import { ACL_INTERNAL } from "./schema.js";

// What a comment's text names, in any form redaction reads: for its reader (`commentContext`), and
// when it's written (`pagesNamed`). A comment keeps them with the
// audience each had, since a page that moves takes its links in pages with it and not those in
// comments: later, the text alone no longer says which page an old path was.
//
// Asked of redaction itself, by hiding pages and seeing whether the text changes, so the two can't
// disagree. Hiding them one at a time would build an index of every page for each (about 90 ms of
// CPU at 3,000 pages): so a cheap look at the text makes a shortlist, one index proves it holds
// every page named, and the rest is asked of a repo of the shortlist alone.

const SEES_NONE: Identity = { mode: "github", login: null, teams: new Set(), repoAccess: false, canWrite: false };
const SEES_INTERNAL: Identity = { ...SEES_NONE, repoAccess: true };
/** An audience no one is in: not a team's slug. */
const HIDDEN = "(hidden)";
/** The most pages the shortlist's indexes may hold between them: about 0.5 s of CPU. A text that needs more isn't a comment anyone wrote. */
const WORK_MAX = 20_000;

/**
 * `text` on the repo page at `from`, as `who` may see it: links to pages, or mirrored pages, they
 * can't see redacted. Pages' own text goes through this too, so the two can't differ.
 */
export function textFor(repo: Repo, mirror: readonly MirrorPage[], from: string, who: Identity, text: string): string {
  const shown = redactLinks(text, from, repo, who);
  return mirror.length ? redactHiddenLinks(shown, mirror.filter((m) => !canSee(m, who)), RESTRICTED) : shown;
}

/** Someone on every team a page is for, per load: what's redacted for them names no page at all. */
const EVERYONE = new WeakMap<Repo, Identity>();

/** What `viewComments` needs of the pages as they are now, for `who` reading `page`'s comments. `mirror`: the load's. */
export function commentContext(repo: Repo, mirror: readonly MirrorPage[], page: Page, who: Identity): CommentContext {
  const as = (reader: Identity, text: string) => textFor(repo, mirror, page.path, reader, text);
  const everyone = EVERYONE.get(repo) ?? { ...SEES_INTERNAL, teams: new Set([...repo.pages, ...mirror].map((p) => p.acl.toLowerCase())) };
  EVERYONE.set(repo, everyone);
  const onNoTeam: Identity = { ...who, teams: new Set() };
  return {
    page: { id: page.id, acl: page.acl, owner_team: page.owner_team },
    who,
    audienceNow: (id) => repo.byId.get(id)?.acl ?? null,
    mentions: once(mentionsIn),
    // Only what anyone would be shown: a page hidden from this reader hides the whole comment, since
    // what's around the link may say what the link did.
    shown: once((text) => {
      const mine = as(who, text);
      return mine === as(everyone, text) ? mine : null;
    }),
    // As a page's text taints (teamsNamed): the teams without which it reads otherwise. Most name none:
    // then it reads the same without any of them, asked once and not for each.
    teams: once((text) => {
      const mine = as(who, text);
      if (as(onNoTeam, text) === mine) return [];
      return [...who.teams].filter((team) => as({ ...who, teams: new Set([...who.teams].filter((t) => t !== team)) }, text) !== mine);
    }),
  };
}

/** `f`, asked once of each text: a page's comments are looked at twice, for what's shown and for what waits. */
function once<T>(f: (text: string) => T): (text: string) => T {
  const known = new Map<string, T>();
  return (text) => {
    if (!known.has(text)) known.set(text, f(text));
    return known.get(text)!;
  };
}

/** `repo` as redaction reads it, holding `pages`, those of `hidden` out of everyone's sight. */
const asking = (repo: Repo, pages: readonly Page[], hidden: (p: Page) => boolean): Repo => ({ ...repo, pages: pages.map((p) => ({ ...p, acl: hidden(p) ? HIDDEN : ACL_INTERNAL })) });

/** As redaction compares names: any case, and a run of letters outside ASCII as one, whichever they are. */
const bare = (s: string) => s.normalize("NFC").toLowerCase().replace(/[^\x00-\x7f]+/g, "\u0001");

/** A text's readings a page's name may be plain in: as written and decoded, then with what doesn't show gone (marks, tags, invisible characters), and a line's end. */
function readings(text: string): string {
  const decoded = percentDecoded(decodeText(text, true));
  const shown = (t: string) => t.replace(/<[^<>]*>/g, "").replace(/\p{Cf}/gu, "").replace(/\\?[~*_`[\]]/g, "");
  return [text, decoded, percentDecoded(decoded)].flatMap((t) => [t, shown(t), shown(t.replace(/\r?\n[ \t>]*/g, ""))]).map(bare).join("\n");
}

/**
 * The pages `text`, a comment on the page at `from`, names, each with its audience now; or null
 * where that can't be said for certain, which a caller refuses. `text` is one its author sees whole
 * (redaction for them left it alone), so it has no link to a page that isn't there.
 */
export function pagesNamed(text: string, from: string, repo: Repo): NamedPage[] | null {
  // Shown whole to someone who sees no page: it names none. Nearly every comment ends here.
  if (redactLinks(text, from, repo, SEES_NONE) === text) return [];
  const plain = readings(text);
  const unmarked = (s: string) => bare(s).replace(/[~*_`[\]]/g, "");
  const says = (name: string) => plain.includes(bare(name)) || plain.includes(unmarked(name));
  // By its file's name, or by where a docs site serves it: a folder's own page, at the folder. One
  // above this page needs no name (`../`), so it's always asked about.
  const root = `${repo.config.knowledge_root.replace(/\/+$/, "")}/`;
  const served = (p: { path: string; slug?: unknown; id?: unknown }) => (p.path.startsWith(root) ? pageRoute(p.path.slice(root.length), p.slug, p.id) : null);
  const here = served(repo.byPath.get(from) ?? { path: from });
  const holds = (place: string, one: string) => place === "" || `${one}/`.startsWith(`${place}/`);
  const candidates = repo.pages.filter((p) => {
    const route = served(p);
    return says(posix.basename(p.path, ".md")) || (route !== null && ((here !== null && holds(route, here)) || says(posix.basename(route))));
  });
  const listed = new Set(candidates);
  // The proof: with every other page hidden, the text still shows whole, so it names none of them.
  if (redactLinks(text, from, asking(repo, repo.pages, (p) => !listed.has(p)), SEES_INTERNAL) !== text) return null;

  const small = { ...repo, invalid: [] };
  // The comment's own page too: on a docs site a link is read from where that page is served.
  const few = repo.pages.filter((p) => listed.has(p) || p.path === from);
  let work = 0;
  const names = (hidden: ReadonlySet<Page>) => {
    work += few.length;
    return redactLinks(text, from, asking(small, few, (p) => hidden.has(p)), SEES_INTERNAL) !== text;
  };
  if (names(new Set())) return null;
  const find = (pages: Page[]): Page[] => {
    if (pages.length === 1 || work > WORK_MAX) return pages;
    const mid = pages.length >> 1;
    const halves = [pages.slice(0, mid), pages.slice(mid)].filter((half) => names(new Set(half)));
    // Named only by both together: taken as named, every one.
    return halves.length ? halves.flatMap(find) : pages;
  };
  if (!names(listed)) return null;
  const named = find(candidates);
  return work > WORK_MAX ? null : named.map((p) => ({ id: p.id, acl: p.acl }));
}
