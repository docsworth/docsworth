import { afterAll, describe, expect, it } from "vitest";
import { channelViews } from "../src/core/channel-view.js";
import { loadRepo } from "../src/core/repo.js";
import { acmeOnGitHub, bestInTurns, makeRepo, page } from "./helpers.js";
import { ALL_SPACES, SEC_PAGE, serveMirror, writeMirror } from "./mirror-helpers.js";

// What a Slack channel may be told, where no one's identity is checked (channel-view.ts). The digest's
// own tests are pro's; these are the function's, on titles and on whole texts.

const R = "[restricted page]";
const PATH = "knowledge/sec/rotate.md";
const repo = makeRepo({
  "knowledge/a.md": page({ id: "a", title: "A" }),
  "knowledge/v2.md": page({ id: "rb-rotate-creds-v2", title: "The next one" }),
  [PATH]: page({ id: "rb-rotate-creds", title: "Rotate", acl: "security" }),
  "knowledge/sec/vault.md": page({ id: "vault", title: "Vault", acl: "security" }),
  "knowledge/sec/long.md": page({ id: `rb-${"long-".repeat(40)}name`, title: "Long", acl: "security" }),
  "knowledge/sec/keys.md": page({ id: "keys-", title: "Keys", acl: "security" }),
  "knowledge/sec/late.md": page({ id: `${"k".repeat(120)}-z`, title: "Late", acl: "security" }),
  "knowledge/sec/dashes.md": page({ id: "rb--two-", title: "Dashes", acl: "security" }),
  "knowledge/bad.md": page({ id: "RB-Bad-Page", title: "Bad", type: "nope" }),
});
afterAll(repo.cleanup);
const from = { path: "knowledge/a.md" };
const shared = (text: string) => channelViews(repo)().text(from, text);
const team = (text: string, slug = "security") => channelViews(repo)(slug).text(from, text);

describe("a channel's view of the pages", () => {
  it("sees what its least privileged reader does: internal pages, and in a team's own channel that team's alone", () => {
    const view = channelViews(repo);
    const page = (acl: string) => ({ acl });
    expect([view().sees(page("internal")), view().sees(page("security"))]).toEqual([true, false]);
    expect([view("security").sees(page("internal")), view("security").sees(page("security")), view("security").sees(page("platform"))]).toEqual([true, true, false]);
  });

  it("redacts a hidden page's path or a link to it, as `read` does, and for its team shows both", () => {
    for (const text of [`See ${PATH} first`, "sec/rotate.md"]) {
      expect(shared(text)).toBe(R);
      expect(team(text)).toBe(text);
      expect(team(text, "platform")).toBe(R);
    }
    expect(shared("Do [the creds](sec/rotate.md) first")).toBe(`Do ${R} first`);
  });

  it("redacts a text that gives a hidden page's id, however it's written", () => {
    for (const text of [
      "After rb-rotate-creds, restart",
      "After RB-Rotate-Creds",
      "(`rb-rotate-creds`)",
      "rb&#45;rotate&#45;creds",
      "rb%2Drotate-creds",
      "rb-**rotate**-creds",
      "rb-<b>rotate</b>-creds",
      "rb-ro\u00adtate-creds",
      "rb-rotate-creds.md",
      "The end of rb-rotate-creds-",
      "rb-rotate-creds--the old way",
      "Now--rb-rotate-creds",
      "Now (-rb-rotate-creds)",
      "rb--two-",
      // An id is as its page has it: its last dash is its own, and one past what's looked up counts.
      "See keys- first",
      `${"k".repeat(120)}-z`,
      // Slack shows these marks, so what's on screen is the id, then a star.
      "rb-rotate-creds*v2*",
      "See rb-**rotate**-creds[1]",
      "**Now**rb-**rotate**-creds",
      `rb-${"long-".repeat(20)}**${"long-".repeat(20)}**name[1]`,
    ]) {
      expect(shared(text), text).toBe(R);
      expect(team(text), text).toBe(text);
    }
    // One whose audience can't be known is hidden from everyone, as its path is.
    expect(repo.invalid.map((p) => p.id)).toEqual(["RB-Bad-Page"]);
    expect([shared("See rb-bad-page"), team("See rb-bad-page")]).toEqual([R, R]);
  });

  it("leaves another page's longer id, and a word that is also an id unless it's written as code", () => {
    for (const text of ["After rb-rotate-creds-v2", "Not old-rb-rotate-creds", "Set up the vault", "`the vault`", "`vault keys`", "Vault: a guide", "The keys", "The `key`"]) expect(shared(text), text).toBe(text);
    // (Padded, as CommonMark and Slack both read code: found by review.)
    for (const text of ["Set up `vault`", "Use ` vault `", "The **`vault`**", "``vault`` first"]) expect(shared(text), text).toBe(R);
  });

  it("costs no more against an id of thousands of characters than against one of a hundred", () => {
    // Marks between letters the id starts with: each letter may start its name (found by review). Before the
    // cut, the long id's took about as many times longer as it is longer.
    const text = "a*".repeat(3000);
    const ids: [string, string] = [`${"a".repeat(3000)}-z`, `${"a".repeat(97)}-z`];
    const views = new Map(
      ids.map((id) => {
        const r = makeRepo({ "knowledge/a.md": page({ id: "b", title: "B" }), "knowledge/s.md": page({ id, title: "S", acl: "security" }) });
        r.cleanup();
        return [id, channelViews(r)()];
      }),
    );
    const [long, short] = bestInTurns((id) => views.get(id)!.text(from, text), ids);
    expect(long).toBeLessThan(5 * Math.max(10, short));
  });

  it("costs no more for a hundred teams than for one", () => {
    // Each team's own index of what it can't see was a copy of nearly the whole repository's (found by review).
    const files = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`knowledge/p${i}.md`, page({ id: `rb-${"long-".repeat(8)}${i}`, title: "P", acl: `team${i % 100}` })]));
    const { cleanup, ...many } = makeRepo(files);
    cleanup();
    // A repo of its own each time: what's worked out for one is kept with it.
    const titles = (teams: string) => {
      const view = channelViews({ ...many });
      for (let i = 0; i < 100; i++) view(`team${i % Number(teams)}`).text(from, `Page ${i} (rb-page-${i}, p${i})`);
    };
    const [hundred, one] = bestInTurns(titles, ["100", "1"]);
    expect(hundred).toBeLessThan(5 * Math.max(10, one));
  });

  it("in a longer text takes the line alone, and reads what's left again as a reader now would", () => {
    expect(shared("# Steps\n\n- One\n- Do rb-rotate-creds\n- Three\n")).toBe(`# Steps\n\n- One\n- ${R}\n- Three\n`);
    // The link leads nowhere, so as Markdown it reads as a hidden page's does. In code it's no link, until
    // the line that opened the code is gone.
    const code = (info: string) => `Intro\n\n\`\`\`${info}\n[Old plan](/gone/page)\n\`\`\`\n`;
    expect(shared(code("sh"))).toBe(code("sh"));
    expect(shared(code("rb-rotate-creds"))).toBe(`Intro\n\n${R}\n${R}\n\`\`\`\n`);
  });

  it("redacts a link to a mirrored page the reader can't see, where the mirror is served", async () => {
    const acme = acmeOnGitHub();
    try {
      await writeMirror(acme.root, ALL_SPACES);
      const text = `Was ${SEC_PAGE.url}`;
      const views = () => channelViews(loadRepo(acme.root));
      expect(views()().text(from, text)).toBe(text); // off: the server names none to redact either
      serveMirror(acme.root);
      expect(views()().text(from, text)).toBe(`Was ${R}`);
      expect(views()("security").text(from, text)).toBe(text);
    } finally {
      acme.cleanup();
    }
  });
});
