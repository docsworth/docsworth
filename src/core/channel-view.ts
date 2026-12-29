import { canSee, type Identity, RESTRICTED } from "./acl.js";
import { servedMirror } from "./mirror-view.js";
import { ANYONE } from "./page-templates.js";
import { textFor } from "./page-text.js";
import { linesWhere, replaceLines } from "./references.js";
import type { Page, Repo } from "./repo.js";

// What may be told of a repository's pages in a channel (the digest's, in Slack), where no one's
// identity is checked: what the least privileged person there may see. In a team's own channel
// that's someone on that team alone; in a shared one, someone on no team.

export interface ChannelView {
  /** May this page be named there? One that may not is counted, never named. */
  sees(page: Pick<Page, "acl">): boolean;
  /**
   * `text` of the page at `page.path` (its title, its body) as it may be shown there: links to pages
   * the reader can't see, and their paths, redacted as `read` does, and a line that gives such a page's id.
   */
  text(page: Pick<Page, "path">, text: string): string;
}

/** `repo`'s views, for a team's own channel or, with no team, a shared one. Made once for a digest: it reads the mirror. */
export function channelViews(repo: Repo): (team?: string) => ChannelView {
  // As the server reads it: a title can link to a mirrored page too.
  const mirror = repo.config.mirror.serve ? servedMirror(repo.root, repo.config.mirror.out_dir) : [];
  // Each id once, with who its pages are for: one index for every team, as a repository can have a hundred.
  // An invalid page's audience can't be known (null), so its id is hidden from everyone, as its path is.
  const ids = new Map<string, Set<string | null>>();
  for (const { id, acl } of [...repo.pages, ...repo.invalid.map((p) => ({ id: p.id, acl: null }))]) {
    if (typeof id !== "string") continue;
    const key = cut(id.toLowerCase());
    ids.set(key, (ids.get(key) ?? new Set()).add(acl));
  }
  const starts = startsOf(ids.keys());
  return (team) => {
    const who: Identity = team === undefined ? ANYONE : { ...ANYONE, teams: new Set([team]) };
    const hides = (id: string) => [...(ids.get(id) ?? [])].some((acl) => acl === null || !canSee({ acl }, who));
    // A text shown whole to someone on no team is whole for a team too, as nearly every title is: that asks one
    // index of the pages for all of them, where each team's own took 7 MB at 5,000 pages.
    const paths = (from: string, text: string) => {
      const open = textFor(repo, mirror, from, ANYONE, text);
      return open === text || team === undefined ? open : textFor(repo, mirror, from, who, text);
    };
    return {
      sees: (page) => canSee(page, who),
      text(page, text) {
        const shown = paths(page.path, text);
        const lines = linesWhere(shown, (v) => idsIn(v, hides, starts));
        // Read again once a line goes: a fence's, say, and what was code is Markdown, whose links are links.
        return lines.size ? paths(page.path, replaceLines(shown, lines, RESTRICTED)) : shown;
      },
    };
  };
}

/** A run of what an id is written with, and the marks a Markdown text may put in one or against it. */
const RUN = /[a-z0-9*_~`[\]-]+/g;
/** Where one name may end and another start: marks, and a dash typed as two (`rb-restore--the old way`). */
const BREAK = /([*_~`[\]]+|-{2,})/;
/** Without the dashes it ends in: a sentence's as likely as an id's. */
const unended = (name: string) => name.replace(/(?<!-)-+$/, "");

/** An id is known by its first 100 characters: it has no longest length, and one of thousands would make a title slow to read. */
const cut = (id: string) => id.slice(0, 100);
/** Every start of each of `ids`: a name that none of them starts with is read no further. */
const startsOf = (ids: Iterable<string>) => new Set([...ids].flatMap((id) => Array.from(id, (_, k) => id.slice(0, k + 1))));

/** Is what `view` has from `start` to `end` between backticks, but for spaces and marks (`` ` vault ` ``)? */
function asCode(view: string, start: number, end: number): boolean {
  const gap = /[\s*_~[\]]/;
  while (start > 0 && gap.test(view[start - 1]!)) start--;
  while (end < view.length && gap.test(view[end]!)) end++;
  return view[start - 1] === "`" && view[end] === "`";
}

/**
 * Where `view`, a reading of a text in lower case, gives an id that `hides` whole: `rb-restore` isn't in
 * `rb-restore-db`, another page's. An id with no dash (`vault`, `k8s`) is a word like any other, so it
 * counts only written as code: hiding every title that says "vault" would tell of a page the
 * title doesn't. One that runs on into a mark (`rb-restore*d*`) counts: Slack shows the marks, and so the id.
 * `starts`: every id's (`startsOf`).
 */
function* idsIn(view: string, hides: (id: string) => boolean, starts: ReadonlySet<string>): Generator<[number, number]> {
  for (const m of view.matchAll(RUN)) {
    // Text, break, text, and so on: a name may start at any text, and go on through marks
    // (`rb-**restore**`), which aren't its own, or two dashes, which may be.
    const parts = m[0].split(BREAK);
    let start = m.index;
    for (let i = 0; i < parts.length; i += 2) {
      let name = "";
      let end = start;
      for (let j = i; j < parts.length; j += 2) {
        name += j === i ? parts[j]!.replace(/^-/, "") : parts[j]!;
        end += parts[j]!.length;
        // As written, and without its last dashes: an id may end in one. Those left out aren't taken with it,
        // as in a view that joins lines the next list item's marker is one.
        for (const id of new Set([name, unended(name)])) if (hides(cut(id)) && (id.includes("-") || asCode(view, start, end))) yield [start, end - (name.length - id.length)];
        const mark = parts[j + 1] ?? "";
        if (mark.startsWith("-")) name += mark;
        if (!starts.has(name)) break;
        end += mark.length;
      }
      start += parts[i]!.length + (parts[i + 1]?.length ?? 0);
    }
  }
}
