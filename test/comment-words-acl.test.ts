import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { searched, wordsAt } from "../src/core/comment-words.js";
import { type CommentsFile, noComments, type StoredComment } from "../src/core/comments.js";
import { plainText } from "../src/core/search.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { type Rng, rng } from "./acl-oracle.js";
import { fixedIdentity, makeRepo, NOW, page } from "./helpers.js";

// The words a comment is on, held against the page's own redaction (R15): whoever reads, what
// `ui_comments` sends them of a page is in what `ui_page` sends them of it, and words that aren't there
// are said to be gone and never sent. Each link's label holds a word of its own, so one that reaches a
// reader whose page doesn't show it is seen wherever in the answer it is.

const CONFIG = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n";
const TARGETS = ["internal", "internal", "security", "security", "payments", "payments"].map((acl, i) => ({ id: `t${i}`, path: `t/target-${i}.md`, acl }));
const PAGES = 45;
const reader = (login: string, userId: number, ...teams: string[]): Identity => ({ mode: "github", login, userId, teams: new Set(teams), repoAccess: true, canWrite: true });
const READERS = [reader("bob", 2), reader("sam", 3, "security"), reader("pia", 4, "payments"), reader("kim", 5, "security", "payments")];

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const FILLER = ["Watch the canary.", "Then wait 10 minutes", "it holds at 5%", "`kubectl get pods`", "**never** by hand", "on call,", "yes", "no", "Ask first."];

/** A page of random blocks. Its links' labels have words of their own (`qz17`), a few of which stand in plain text too. */
function body(r: Rng, n: number): { text: string; marks: string[] } {
  const marks: string[] = [];
  const link = () => {
    const mark = `qz${n}x${marks.length}`;
    marks.push(mark);
    const label = pick(r, [mark, `the ${mark} page`, `${mark} yes`, `**${mark}** 5%`]);
    const to = `t/target-${Math.floor(r() * TARGETS.length)}.md`;
    return pick(r, [`[${label}](${to})`, `[${label}](${to} "${mark}t")`, `<a href="${to}">${label}</a>`, `[${label}](https://github.com/acme/knowledge/blob/main/knowledge/${to})`]);
  };
  const words = () => Array.from({ length: 1 + Math.floor(r() * 6) }, () => (r() < 0.3 ? link() : r() < 0.1 && marks.length ? pick(r, marks) : pick(r, FILLER))).join(" ");
  const block = () =>
    pick(r, [
      words,
      () => `## ${words()}`,
      () => `- ${words()}\n- [ ] ${words()}\n  - ${words()}`,
      () => `1. ${words()}\n2. ${words()}`,
      () => `| a | b |\n| --- | --- |\n| ${words()} | ${words()} |\n| ${words()} | yes |`,
      () => `> [!NOTE]\n> ${words()}`,
      () => `<details>\n<summary>more</summary>\n\n${words()}\n\n</details>`,
      () => `\`\`\`\n${words()}\n\`\`\``,
    ])();
  return { text: Array.from({ length: 2 + Math.floor(r() * 6) }, block).join("\n\n"), marks };
}

/** Without spaces, or pipes: a snippet puts one between a table's cells, and a table redaction broke up shows its own. */
const bare = (s: string) => s.replace(/[\s|]+/g, "");
/** A page's text as it shows. */
const shown = (markdown: string) => bare(plainText(markdown));

describe.each([1, 2])("the words a comment is on, seed %i", (seed) => {
  const r = rng(seed);
  const pages = Array.from({ length: PAGES }, (_, n) => ({ id: `p${n}`, title: `Page ${n}`, ...body(r, n) }));
  let loader: RepoLoader;
  let root = "";
  let cleanup = () => {};
  const as = (who: Identity) => {
    const s = new KnowledgeService(root, fixedIdentity(who), () => NOW, loader);
    s.surface = "http";
    return s;
  };
  const made = new Map<string, StoredComment[]>();

  beforeAll(() => {
    const repo = makeRepo(
      {
        "knowledge/index.md": page({ id: "home", title: "Home" }),
        ...Object.fromEntries(TARGETS.map((t) => [`knowledge/${t.path}`, page({ id: t.id, title: `Target ${t.id}`, acl: t.acl, owner_team: t.acl === "internal" ? "platform" : t.acl })])),
        ...Object.fromEntries(pages.map((p) => [`knowledge/${p.id}.md`, page({ id: p.id, title: p.title, owner_team: "platform" }, `# ${p.title}\n\n${p.text}\n`)])),
      },
      { config: CONFIG },
    );
    ({ cleanup, root } = repo);
    loader = new RepoLoader(repo.root, { now: () => NOW });
    loader.comments.refresh = () => {};
    // Words of each page as someone who saw all of it chose them, or of it before an edit.
    for (const p of pages) {
      const comments = Array.from({ length: 6 }, (_, i): StoredComment => {
        const gone = r() < 0.25 ? `Gone qz${p.id}gone${i} since. ` : "";
        const text = gone + plainText(p.text).replace(/ \| /g, " ");
        const marks = [...text.matchAll(/qz\w+/g)];
        const near = marks.length && r() < 0.6 ? pick(r, marks).index : Math.floor(r() * text.length);
        const start = gone && r() < 0.7 ? 0 : Math.max(0, near - Math.floor(r() * r() * 30));
        const end = Math.min(text.length, start + 2 + Math.floor(r() * 40));
        return { id: `${i}`.padStart(16, "0"), by: { login: "sam", id: 3 }, at: `2026-11-01T12:00:0${i}.000Z`, acl: "internal", text: `comment ${i}`, on: { version: "a".repeat(40), ...wordsAt(text, start, end) } };
      }).filter((c) => c.on!.exact);
      made.set(p.id, comments);
      loader.comments.remember(p.id, { ...noComments(p.id), comments } satisfies CommentsFile, "f".repeat(40));
    }
  });
  afterAll(() => cleanup());

  it("is cut from the reader's own page, or said to be gone: never what their page doesn't show", { timeout: 120_000 }, async () => {
    const seen = { found: 0, hidden: 0, edited: 0, neighbours: 0 };
    const reads = READERS.flatMap((who) => pages.map((p) => ({ who, p })));
    await Promise.all(
      reads.map(async ({ who, p }) => {
        const their = await as(who).uiPage({ id: p.id });
        if (!("content" in their)) throw new Error("a mirrored page");
        const text = shown(their.content!.replace(/^# .*\n/, ""));
        const answer = await as(who).uiComments({ id: p.id });
        const all = JSON.stringify(answer);
        const [whole, here] = [shown(p.text), JSON.stringify([their.content, their.title])];
        // Every word that's a label's own, and not on their page.
        for (const [mark] of `${p.text} ${JSON.stringify(made.get(p.id))}`.matchAll(/qz\w+/g)) if (!here.includes(mark)) expect(all.includes(mark), `${who.login} ${p.id}: ${mark} in ${all}`).toBe(false);
        for (const c of made.get(p.id)!) {
          const on = answer.threads.find((t) => t.id === c.id)!.on;
          const exact = bare(c.on!.exact);
          if (on && "words" in on) {
            seen.found++;
            expect(bare(on.words)).toBe(exact);
            // As one stretch, so nothing between them is left out either.
            expect(text).toContain(bare(on.before + on.words + on.after));
            if (![c.on!.before, c.on!.after].every((s) => text.includes(bare(s)))) seen.neighbours++;
            continue;
          }
          expect(on, `${who.login} ${p.id} ${JSON.stringify(c.on)}`).toEqual({ gone: true });
          if (!text.includes(exact)) whole.includes(exact) ? seen.hidden++ : seen.edited++;
        }
      }),
    );
    // Or it proves nothing: each happens often, and a hidden neighbour of words that show.
    for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(50);
  });
});

it("two readings of a page's text agree on where words are", () => {
  // `searched` against the reading above, which knows nothing of it.
  const { text } = body(rng(9), 0);
  expect(searched(plainText(text, " ")).bare).toBe(shown(text));
});
