import { useEffect, useMemo, useState } from "preact/hooks";
import { type LinksTo, linksTo, type WrittenLink } from "../link-check.js";
import { RESTRICTED_PLACEHOLDER } from "../page-copy.js";

// The line by the editor that says which links of the text lead nowhere (../link-check.ts). A reader is shown
// `[restricted page]` for a page they can't see and for one that isn't there alike; so is whoever writes the
// link, in the same words, while they can still put it right. It never stops a save.

/** `ui_link_check`: the paths that are no page this person can see, and how many are pages of another audience. */
export interface LinkCheckAnswer {
  none: string[];
  others: number;
}
export type CheckLinks = (paths: string[]) => Promise<LinkCheckAnswer>;

/** The most paths one call takes (core's MAX_LINK_PATHS). */
const A_CALL = 200;
/** Links named one by one, before "and 4 more". */
const NAMED = 3;
const NOTHING: LinksTo = { pages: [], headings: [], restricted: 0 };

const cut = (s: string) => (s.length > 60 ? `${s.slice(0, 59).trimEnd()}\u2026` : s);
/** Links by their words and where they go: "“the guide” (./guide.md), “the rest” (../rest.md) and 2 more". */
function named(links: readonly WrittenLink[]): string {
  const first = links.slice(0, NAMED).map((l) => (l.text && l.text !== l.dest ? `\u201c${cut(l.text)}\u201d (${cut(l.dest)})` : cut(l.dest)));
  const more = links.length - first.length;
  if (more) return `${first.join(", ")} and ${more} more`;
  return first.length > 1 ? `${first.slice(0, -1).join(", ")} and ${first.at(-1)}` : first[0]!;
}

/**
 * What's said of `to`, given the server's answer; none where there's nothing to say. A line that reads `[restricted page]`
 * can't be changed from here (../edits.ts), so once a mistyped link is saved it's too late to put right on this screen.
 */
export function saysOf(to: LinksTo, answer: LinkCheckAnswer | null): string[] {
  const none = new Set(answer?.none);
  const dead = to.pages.filter((l) => none.has(l.path));
  const others = answer?.others ?? 0;
  const many = to.restricted > 1;
  return [
    ...(dead.length ? [`${named(dead)} ${dead.length > 1 ? "lead" : "leads"} to no page you can see.`] : []),
    ...(to.restricted ? [`${many ? `${to.restricted} links here read` : "One link here reads"} ${RESTRICTED_PLACEHOLDER}: ${many ? "they lead" : "it leads"} to no page you can see, for another team or not there at all. Such a line is changed in the file itself: docsworth lint names the links to nothing.`] : []),
    ...(others ? [`${others > 1 ? `${others} links lead to pages` : "One link leads to a page"} not everyone who reads this one can see. They'll see ${RESTRICTED_PLACEHOLDER} there.`] : []),
    ...(to.headings.length ? [`${named(to.headings)} ${to.headings.length > 1 ? "lead" : "leads"} to no heading on this page.`] : []),
  ];
}

/**
 * `text` is the page at `from`, under the knowledge root `root`. Read as the screen opens and once typing has
 * paused, and the server asked only as the paths its links lead to change, or whom `check` asks for (`acl`, the page's
 * audience, which someone can change while it's edited). With no answer (a server from
 * before the tool, a policy that refuses it), what the text alone shows is said.
 */
export function LinkCheck({ text, from, root, acl = "", check, pause = 700 }: { text: string; from: string; root: string | null; acl?: string; check: CheckLinks; /** For tests. */ pause?: number }) {
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    if (text === settled) return;
    const later = setTimeout(() => setSettled(text), pause);
    return () => clearTimeout(later);
  }, [text]);
  const to = useMemo(() => (root === null || !from ? NOTHING : linksTo(settled, from, root)), [settled, from, root]);
  const paths = [...new Set(to.pages.map((l) => l.path))].sort();
  // The last answer stands while the next one comes: a path no longer linked isn't said either way.
  const [answer, setAnswer] = useState<LinkCheckAnswer | null>(null);
  useEffect(() => {
    if (!paths.length) return setAnswer(null);
    let live = true;
    const calls = Array.from({ length: Math.ceil(paths.length / A_CALL) }, (_, i) => check(paths.slice(i * A_CALL, (i + 1) * A_CALL)));
    Promise.all(calls).then(
      (all) => live && setAnswer({ none: all.flatMap((a) => a.none), others: all.reduce((n, a) => n + a.others, 0) }),
      () => live && setAnswer(null),
    );
    return () => {
      live = false;
    };
  }, [acl, paths.join("\n")]);
  const says = saysOf(to, answer);
  // There from the start, so a screen reader hears what comes into it.
  return (
    <div class="dw-link-check" role="status">
      {says.map((s) => (
        <p class="dw-hint" key={s}>
          {s}
        </p>
      ))}
    </div>
  );
}
