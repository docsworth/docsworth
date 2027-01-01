import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canSee, redactLinks } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { localFilePath } from "../src/core/local-identity.js";
import { hiddenWords, SAYS_NOTHING, shownIn } from "../src/core/own-words.js";
import { percentDecoded } from "../src/core/references.js";
import { loadRepo } from "../src/core/repo.js";
import { plainText } from "../src/core/search.js";
import { KnowledgeService } from "../src/core/service.js";
import { FUZZ_IDENTITIES, fuzzRepo } from "./acl-fuzz-fixture.js";
import { body, rng } from "./acl-oracle.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, asPr, bestInTurns, copyAcme, NOW } from "./helpers.js";

// A page whose own text names a restricted page, edited in the web app by someone who can see both.
// Opening it used to refuse its own save. What the text keeps from the page's other readers still can't
// be written where they'd see it.

const INDEX = "knowledge/index.md"; // the example's home page: links to security's policy, and to payments' ledger
const PAGE = (id: string, title: string, extra: string[], body: string) =>
  `---\n${[`title: ${title}`, `id: ${id}`, "type: runbook", "status: canonical", "owner_team: platform", "last_verified: 2026-10-20", "review_every: 90d", ...extra].join("\n")}\n---\n${body}`;
const TO = "../security/rotate-db-credentials.md";
const URL_TO = "https://github.com/acme/knowledge/blob/main/knowledge/security/rotate-db-credentials.md";
const LABEL = "the vault drill";
/** By id: each form redaction reads as naming the hidden page, on an internal page. */
const FORMS: Record<string, string> = {
  "own-link": `See [${LABEL}](${TO}) first.`,
  "own-reference": `See [${LABEL}][r] first.\n\n[r]: ${TO}`,
  "own-anchor": `See <a href="${TO}">${LABEL}</a> first.`,
  "own-url": `See ${URL_TO} first.`,
  "own-path": "See knowledge/security/rotate-db-credentials.md first.",
};
const LAST = "Then tell the team.";

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
const file = (id: string) => `knowledge/runbooks/${id}.md`;
beforeEach(() => {
  acme = acmeOnGitHub();
  for (const [id, text] of Object.entries(FORMS)) writeFileSync(join(acme.root, file(id)), PAGE(id, "Own words", [], `# Own words\n\n${text}\n\n${LAST}\n`));
  writeFileSync(join(acme.root, file("own-description")), PAGE("own-description", "Own words", [`description: "See [${LABEL}](${TO}) first."`], `# Own words\n\n${LAST}\n`));
  writeFileSync(join(acme.root, file("own-title")), PAGE("own-title", `"See [${LABEL}](${TO})"`, [], `# Own words\n\n${LAST}\n`));
  gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    { alice: { login: "alice", teams: ["platform"], push: true }, sam: { login: "sam", teams: ["security", "platform"], push: true }, pat: { login: "pat", teams: ["security", "payments"], push: true }, kim: { login: "kim", teams: ["security", "payments", "devex"], push: true } },
    acme.root,
  );
});
afterEach(() => {
  acme.cleanup();
  expect(gh.violations).toEqual([]);
});

const service = (token: string) => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(token, { fetch: gh.fetch })), () => NOW);
const failure = (p: Promise<unknown>) => p.then(
  (r) => {
    throw new Error(`expected a refusal, got ${JSON.stringify(r)}`);
  },
  (e: { code: string; message: string }) => ({ code: e.code, message: e.message }),
);
/** What the web app asks for by itself when a page opens, then Edit. */
const open = async (s: KnowledgeService, id: string) => {
  const page = await s.uiPage({ id });
  await s.uiLinksOut({ id });
  await s.uiBacklinks({ id });
  await s.uiRelated({ id });
  await s.uiComments({ id });
  // The sidebar: the page's own folder, where its title shows.
  await s.uiTree({ with_acl: "internal", current: id, path: posix.dirname("path" in page ? page.path : "").replace(/^knowledge\/?/, "") || "." });
  return page as typeof page & { blocked_by?: string[] };
};
const edit = (id: string, text: string) => ({ id, edits: [{ old: LAST, new: text }], reason: "clearer" });
const words = (quoted: string) => ({
  code: "forbidden",
  message: expect.stringContaining(`\`${quoted}\``),
});

describe("a page whose own text names a restricted page", () => {
  it.each([...Object.keys(FORMS), "own-description", "own-title"])("%s: can be edited by someone who can see that page, from the tab that opened it", async (id) => {
    expect(JSON.stringify(await service("alice").uiPage({ id }))).toContain("[restricted page]"); // the premise: hidden from others
    const s = service("sam");
    expect(await open(s, id)).not.toHaveProperty("blocked_by");
    const r = await s.proposeEdit(edit(id, "Then tell everyone."));
    expect(gh.file(file(id), r.branch)).toContain("Then tell everyone.");
  });

  it("the example's own home page can", async () => {
    const s = service("sam");
    expect((await open(s, "index")).content).toContain("security/");
    const main = gh.file(INDEX)!;
    const r = await s.proposeEdit({ id: "index", append: "Ask in #docs if a page is missing.", reason: "help" });
    expect(gh.file(INDEX, r.branch)).toBe(`${main.trimEnd()}\n\nAsk in #docs if a page is missing.\n`);
  });

  it.each(["own-link", "own-reference", "own-anchor"])("%s: can't have the hidden link's label written where others would read it", async (id) => {
    const s = service("sam");
    await open(s, id);
    expect(await failure(s.proposeEdit(edit(id, "Then run a Vault Drill.")))).toMatchObject(words("vault drill"));
    expect(gh.createdBranches.size).toBe(0);
  });

  it.each([...Object.keys(FORMS), "own-description", "own-title"])("%s: nor its path, in any spelling that shows", async (id) => {
    const s = service("sam");
    await open(s, id);
    expect(await failure(s.proposeEdit(edit(id, "Then rotate db credentials.")))).toMatchObject(words("rotate db credentials"));
    expect(gh.createdBranches.size).toBe(0);
  });

  it("nor the id of the page it goes to, which its link in the app shows", async () => {
    const s = service("sam");
    expect(Object.values((await s.uiPage({ id: "own-link" })).links)).toContain("rb-rotate-db-creds");
    expect(await failure(s.proposeEdit(edit("own-link", "Then rb-rotate-db-creds.")))).toMatchObject(words("rb rotate db"));
  });

  // Drawn, each reads "the vault drill"; as written, none holds those words running.
  it.each([
    "Then the vault <!-- x --> drill.",
    "Then the v&#97;ult drill.",
    "Then [the vault](https://example.com) drill.",
    "Then the **va**ult drill.",
    "Then the vau\\\nlt? No: the vault\ndrill.",
    "Then the\u00a0vault\u200b drill.",
    "| the vault drill |\n|---|\n| x |",
    "[x](https://example.com \"the vault drill\")",
    "<!-- the vault drill -->",
    "See https://example.com/search?q=the%20vault%20drill.",
  ])("nor with markup between, or where only the source shows them: %j", async (text) => {
    const s = service("sam");
    await open(s, "own-link");
    expect(await failure(s.proposeEdit(edit("own-link", text)))).toMatchObject(words("vault drill"));
    expect(gh.createdBranches.size).toBe(0);
  });

  it("nor by taking the link off them, on the branch's newer text too", async () => {
    const s = service("sam");
    await open(s, "own-link");
    expect(await failure(s.proposeEdit({ id: "own-link", edits: [{ old: `[${LABEL}](${TO})`, new: LABEL }], reason: "r" }))).toMatchObject(words("vault drill"));
    // Another label by now, which this tab was never shown.
    gh.push("main", file("own-link"), gh.file(file("own-link"))!.replace(LABEL, "the quarterly exercise"));
    expect(await failure(s.proposeEdit({ id: "own-link", edits: [{ old: `](${TO})`, new: "" }, { old: "See [", new: "See " }], reason: "r" }))).toMatchObject(words("quarterly exercise"));
  });

  it("nor from a link to another team's page that the branch's newer text has, which this tab was never shown", async () => {
    const LEDGER = "../services/ledger/index.md";
    gh = new FakeGitHub("acme/knowledge", "acme", { ada: { login: "ada", teams: ["security", "payments"], push: true } }, acme.root);
    const s = service("ada");
    await open(s, "own-link");
    gh.push("main", file("own-link"), `${gh.file(file("own-link"))!}\nAsk the [ledger rota](${LEDGER}).\n`);
    // Security's readers would see it anew: the one kind of reader who sees all this tab was shown.
    const e = await failure(s.proposeEdit({ id: "own-link", edits: [{ old: `[ledger rota](${LEDGER})`, new: `[ledger rota](${TO})` }], reason: "r" }));
    expect(e).toMatchObject(words("ledger rota"));
    expect(e.message).toContain("not on @acme/payments words");
  });

  it("nor by someone who has left the team since, as a reader with no other team, or on another's link", async () => {
    const LEDGER = "../services/ledger/index.md";
    for (const [teams, next] of [[[], `Then ${LABEL}.`], [["platform"], `Then ${LABEL}.`], [["payments"], `Then [${LABEL}](${LEDGER}).`]] as const) {
      const accounts = { ada: { login: "ada", teams: ["security", ...teams], push: true } };
      gh = new FakeGitHub("acme/knowledge", "acme", accounts, acme.root);
      const s = service("ada");
      await open(s, "own-link");
      accounts.ada = { login: "ada", teams: [...teams], push: true };
      expect(await failure(s.proposeEdit(edit("own-link", next)))).toMatchObject(words("vault drill"));
    }
  });

  it("nor where the words others see stand apart, one ending the page's text and one starting its title", async () => {
    const path = file("own-link");
    const text = gh.file(path)!.replace("title: Own words", "title: Drill steps") + "\nThen lock the vault.\n";
    writeFileSync(join(acme.root, path), text);
    gh.push("main", path, text);
    const s = service("sam");
    await open(s, "own-link");
    expect(await failure(s.proposeEdit(edit("own-link", `Then ${LABEL}.`)))).toMatchObject(words("vault drill"));
  });

  it("nor once the page no longer holds them, or in a pull request added to", async () => {
    const s = service("sam");
    await open(s, "own-link");
    const mine = asPr(await s.proposeEdit({ id: "own-link", edits: [{ old: `See [${LABEL}](${TO}) first.`, new: "See the drill first." }], reason: "r" }));
    expect((await s.uiPrPage({ id: "own-link", pr_number: mine.pr_number })).content).not.toContain(LABEL);
    const more = (text: string) => s.proposeEdit({ id: "own-link", pr_number: mine.pr_number, edits: [{ old: LAST, new: text }], reason: "r" });
    expect(await failure(more("Then the vault drill."))).toMatchObject(words("vault drill"));
    await more("Then stop.");
    expect(gh.file(file("own-link"), mine.branch)).toContain("Then stop.");
  });

  it("takes a move, whose rewritten link hides them still", async () => {
    const s = service("sam");
    await open(s, "own-link");
    // The link follows the move, and stays hidden.
    const moved = asPr(await s.proposeEdit({ id: "own-link", move_to: "runbooks/drills/own-link.md", reason: "r" }));
    expect(gh.file("knowledge/runbooks/drills/own-link.md", moved.branch)).toContain(`[${LABEL}](../${TO})`);
  });

  it("in a script without spaces too", async () => {
    const label = "\u91d1\u5eab\u8a13\u7df4";
    writeFileSync(join(acme.root, file("own-link")), readFileSync(join(acme.root, file("own-link")), "utf8").replace(LABEL, label));
    gh.push("main", file("own-link"), readFileSync(join(acme.root, file("own-link")), "utf8"));
    const s = service("sam");
    await open(s, "own-link");
    expect(await failure(s.proposeEdit(edit("own-link", `\u6b21\u306b${label}\u3092\u3059\u308b`)))).toMatchObject({ code: "forbidden", message: expect.stringContaining("\u91d1 \u5eab \u8a13") });
  });

  it("nor in a comment, which can link to the page", async () => {
    const s = service("sam");
    await open(s, "own-link");
    const say = (text: string) => s.uiComment({ id: "own-link", action: "add", text });
    expect(await failure(say("Is the vault drill still on?"))).toMatchObject(words("vault drill"));
    expect(gh.createdBranches.size).toBe(0);
    // Read whole, never as a page's file, whose keys and notes aren't its text.
    expect(await failure(say("---\n# The vault drill is on Friday\nx: y\n---\nok"))).toMatchObject(words("vault drill"));
    expect(await failure(say("---\nthe vault drill: y\n---\nok"))).toMatchObject(words("vault drill"));
    await say("Is this still right?");
    await say(`[${LABEL}](${TO}) is what this means.`);
  });

  it("can still be edited once a comment on it links to that page too", async () => {
    const first = service("sam");
    await open(first, "own-link");
    await first.uiComment({ id: "own-link", action: "add", text: `[${LABEL}](${TO}) is what this means.` });
    await first.uiComment({ id: "own-link", action: "add", text: "Is this still right?" });
    const s = service("sam");
    await open(s, "own-link");
    expect(await open(s, "own-link")).not.toHaveProperty("blocked_by");
    await s.proposeEdit(edit("own-link", "Then stop."));
  });

  it("nor in the reason, a field, an append, a whole body, or the new path of a move", async () => {
    const s = service("sam");
    const id = "own-link";
    const { content } = await open(s, id);
    for (const change of [
      { edits: [{ old: LAST, new: "Then stop." }], reason: "the vault drill moved" },
      { frontmatter: { description: "Before the vault drill." }, reason: "r" },
      { frontmatter: { title: "The vault drill" }, reason: "r" },
      { append: "Then the vault drill.", reason: "r" },
      { append: "Then the vault drill.", frontmatter: { review_every: "30d" }, reason: "r" },
      { body: `${content}\nThen the vault drill.\n`, reason: "r" },
      { content: `${gh.file(file(id))}\nThen the vault drill.\n`, reason: "r" },
      { move_to: "runbooks/the-vault-drill.md", reason: "r" },
      // A file it's to name, or to stop naming: refused before anyone asks whether it's there.
      { frontmatter: { sources: { add: [{ repo: "acme/infra", path: "the-vault-drill.sh" }] } }, reason: "r" },
      { frontmatter: { sources: { remove: [{ repo: "acme/infra", path: "the-vault-drill.sh" }] } }, reason: "r" },
      { move_to: "runbooks/elsewhere.md", edits: [{ old: LAST, new: "Then the vault drill." }], reason: "r" },
    ])
      expect(await failure(s.proposeEdit({ id, ...change })), JSON.stringify(change)).toMatchObject(words("vault drill"));
    expect(gh.createdBranches.size).toBe(0);
  });

  it("nor in a field its readers are shown as written, even as the link: nothing there is redacted", async () => {
    const id = "own-link";
    const s = service("sam");
    await open(s, id);
    const label = (tag: string) => s.proposeEdit({ id, edits: [{ old: "owner_team: platform", new: `owner_team: platform\napplies_to: [${JSON.stringify(tag)}]` }], reason: "r" });
    expect(await failure(label("knowledge/security/rotate-db-credentials.md"))).toMatchObject(words("security rotate db"));
    expect(await failure(label(`[${LABEL}](${TO})`))).toMatchObject(words("vault drill"));
    await label("deploys");
    // One that's there already may stay.
    const path = file(id);
    const text = gh.file(path)!.replace("owner_team: platform", 'owner_team: platform\napplies_to: ["vault drill"]');
    writeFileSync(join(acme.root, path), text);
    gh.push("main", path, text);
    const again = service("sam");
    await open(again, id);
    await again.proposeEdit(edit(id, "Then stop."));
    await again.uiComment({ id, action: "add", text: "Is the vault drill still on?" });
  });

  it("takes the link moved, repeated or written again: it stays hidden from those who can't see its page", async () => {
    const s = service("sam");
    await open(s, "own-link");
    const r = await s.proposeEdit(edit("own-link", `Again: [${LABEL}](${TO}).`));
    expect(gh.file(file("own-link"), r.branch)).toContain(`Again: [${LABEL}](${TO}).`);
  });

  it("takes words the page already shows everyone", async () => {
    const path = file("own-link");
    const text = `${readFileSync(join(acme.root, path), "utf8")}\nEveryone knows the vault drill.\n`;
    writeFileSync(join(acme.root, path), text);
    gh.push("main", path, text);
    const s = service("sam");
    await open(s, "own-link");
    await s.proposeEdit(edit("own-link", "Then do the vault drill again."));
  });

  it("takes any change, comment or reason where another part of the page shows them", async () => {
    const path = file("own-link");
    const text = gh.file(path)!.replace("last_verified:", "description: About the vault drill.\nlast_verified:");
    writeFileSync(join(acme.root, path), text);
    gh.push("main", path, text);
    const s = service("sam");
    await open(s, "own-link");
    await s.proposeEdit({ ...edit("own-link", "Then stop."), reason: "the vault drill changed" });
    await s.uiComment({ id: "own-link", action: "add", text: "Is the vault drill still on?" });
  });

  it("takes a link to a page everyone can see, though the hidden one's address starts the same", async () => {
    const s = service("sam");
    await open(s, "own-url");
    await s.proposeEdit(edit("own-url", "See https://github.com/acme/knowledge/blob/main/knowledge/runbooks/deploy-production.md too."));
  });

  it("takes ordinary words that stood beside a hidden address, or were a link's only words", async () => {
    const path = file("own-url");
    const text = gh.file(path)!.replace(FORMS["own-url"]!, `Don't ask ${URL_TO} first: it's the team's.\n\nThe policy is [here](${TO}).`);
    writeFileSync(join(acme.root, path), text);
    gh.push("main", path, text);
    const s = service("sam");
    await open(s, "own-url");
    await s.proposeEdit(edit("own-url", "Ask here first. Don't tell the lead's team; it's late."));
  });

  it("takes words that would only run together across two texts: the page's end, and its title", async () => {
    const s = service("sam");
    await open(s, "own-link");
    await s.proposeEdit({ ...edit("own-link", "Then lock the vault."), frontmatter: { title: "Drill steps" } });
  });

  it("nor as a link to a page that isn't there: hidden from everyone now, it would show once one is", async () => {
    const s = service("sam");
    await open(s, "own-link");
    const next = `Then [${LABEL}](../security/not-there.md).`;
    expect(await failure(s.proposeEdit(edit("own-link", next)))).toMatchObject(words("vault drill"));
  });

  describe("with a link on the same line that the editor can't see either", () => {
    const LEDGER = "../services/ledger/index.md"; // payments', and sam isn't on payments
    it.each([LEDGER, "../security/not-there.md"])("%s: nor can the label be written, but the page can be edited and moved", async (other) => {
      const path = file("own-link");
      const text = gh.file(path)!.replace(FORMS["own-link"]!, `See [${LABEL}](${TO}) and [the rest](${other}).`);
      writeFileSync(join(acme.root, path), text);
      gh.push("main", path, text);
      const s = service("sam");
      expect((await open(s, "own-link")).content).toMatch(/the vault drill.*\[restricted page\]/); // the premise: one shown, one not
      expect(await failure(s.proposeEdit(edit("own-link", "Then run the vault drill.")))).toMatchObject(words("vault drill"));
      expect(await failure(s.proposeEdit(edit("own-link", `Then [${LABEL}](${other}).`)))).toMatchObject(words("vault drill"));
      await s.proposeEdit(edit("own-link", "Then stop."));
      await s.proposeEdit({ id: "own-link", move_to: "runbooks/drills/own-link.md", reason: "r" });
    });
  });

  describe("by someone on another restricted team too", () => {
    const LEDGER = "../services/ledger/index.md"; // payments'
    const LEDGER_PATH = "knowledge/services/ledger/index.md";
    it("nor where that team's readers would see them, though most wouldn't", async () => {
      const s = service("pat");
      await open(s, "own-link");
      for (const text of [`Then [${LABEL}](${LEDGER}).`, `Then the vault drill, in ${LEDGER_PATH}.`, `Then <a href="${LEDGER}">${LABEL}</a>.`]) {
        expect(await failure(s.proposeEdit(edit("own-link", text))), text).toMatchObject(words("vault drill"));
        expect(await failure(s.uiComment({ id: "own-link", action: "add", text })), text).toMatchObject(words("vault drill"));
      }
      // Of the other team's page itself, and of both, each word where it's hidden: nothing new to anyone.
      await s.proposeEdit(edit("own-link", `Then [the ledger](${LEDGER}), and [${LABEL}](${TO}) again.`));
      expect(gh.createdBranches.size).toBe(1);
    });

    it("nor in a link to a third team's page, where one team's readers see them already", async () => {
      const path = file("own-link");
      const text = gh.file(path)!.replace(FORMS["own-link"]!, `See [${LABEL}](${TO}).\n\nAnd [${LABEL}](${LEDGER}).`);
      writeFileSync(join(acme.root, path), text);
      gh.push("main", path, text);
      const plan = "knowledge/services/ledger/growth-plan.md";
      writeFileSync(join(acme.root, plan), readFileSync(join(acme.root, LEDGER_PATH), "utf8").replace(/^id: .*$/m, "id: growth-plan").replace(/^acl: .*$/m, "acl: devex"));
      gh.push("main", plan, readFileSync(join(acme.root, plan), "utf8"));
      const s = service("kim");
      expect((await open(s, "own-link")).content).toContain(`[${LABEL}](${LEDGER})`);
      expect(await failure(s.proposeEdit(edit("own-link", `Then [${LABEL}](../services/ledger/growth-plan.md).`)))).toMatchObject(words("vault drill"));
      await s.proposeEdit(edit("own-link", `Then [${LABEL}](${LEDGER}) again.`));
    });

    it("nor on a line that shows to someone on two more teams alone", async () => {
      // Two teams' readers see the words, each by their own link; a line with two bare paths shows to who's on both.
      const under = (id: string, acl: string) => {
        const path = `knowledge/services/ledger/${id}.md`;
        writeFileSync(join(acme.root, path), readFileSync(join(acme.root, LEDGER_PATH), "utf8").replace(/^id: .*$/m, `id: ${id}`).replace(/^acl: .*$/m, `acl: ${acl}`));
        return path;
      };
      const [one, two] = [under("plan-one", "devex"), under("plan-two", "sre")];
      const path = file("own-link");
      writeFileSync(join(acme.root, path), readFileSync(join(acme.root, path), "utf8").replace(FORMS["own-link"]!, `See [${LABEL}](${TO}).\n\nAnd [${LABEL}](${LEDGER}).`));
      gh = new FakeGitHub("acme/knowledge", "acme", { ada: { login: "ada", teams: ["security", "payments", "devex", "sre"], push: true } }, acme.root);
      const s = service("ada");
      await open(s, "own-link");
      expect(await failure(s.proposeEdit(edit("own-link", `The vault drill: ${one} ${two}`)))).toMatchObject(words("vault drill"));
    });

    it("takes back what the page showed that team's readers, once it's gone", async () => {
      const path = file("own-link");
      const text = gh.file(path)!.replace(LAST, `${LAST}\n\nAnd [the ledger rota](${LEDGER}).`);
      writeFileSync(join(acme.root, path), text);
      gh.push("main", path, text);
      const s = service("pat");
      await open(s, "own-link");
      const mine = asPr(await s.proposeEdit({ id: "own-link", edits: [{ old: `And [the ledger rota](${LEDGER}).`, new: "And." }], reason: "r" }));
      const more = (next: string) => s.proposeEdit({ id: "own-link", pr_number: mine.pr_number, edits: [{ old: "And.", new: next }], reason: "r" });
      expect(await failure(more("And the ledger rota."))).toMatchObject(words("ledger rota"));
      await more(`And [the ledger rota](${LEDGER}).`);
    });
  });

  it("nor by a move that leaves a link behind: one in HTML isn't rewritten, so its label would show", async () => {
    const s = service("sam");
    await open(s, "own-anchor");
    expect(await failure(s.proposeEdit({ id: "own-anchor", move_to: "runbooks/drills/own-anchor.md", reason: "r" }))).toMatchObject(words("security rotate db"));
    expect(gh.createdBranches.size).toBe(0);
  });

  it("takes no file: what one holds can't be checked", async () => {
    const s = service("sam");
    await open(s, "own-link");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64").toString("base64");
    expect(await failure(s.proposeEdit({ id: "own-link", edits: [{ old: LAST, new: "![shot](own-link.assets/shot.png)" }], attachments: [{ name: "shot.png", data: png }], reason: "r" }))).toMatchObject({
      code: "forbidden",
      message: expect.stringContaining("can't be checked"),
    });
    expect(gh.createdBranches.size).toBe(0);
  });
});

describe("whoever reads it", () => {
  const TEAMS = ["security", "payments", "devex", "sre"];
  const TARGETS = [TO, "../services/ledger/index.md", "../services/ledger/plan-devex.md", "../services/ledger/plan-sre.md", "deploy-production.md", "../security/not-there.md"];
  // Named by its path alone, a page hides the whole line, from whoever can't see it.
  const PATHS = ["security/rotate-db-credentials.md", "services/ledger/index.md", "services/ledger/plan-devex.md", "services/ledger/plan-sre.md"].map((p) => `knowledge/${p}`);
  const LABELS = ["alfa bravo charlie", "delta echo foxtrot", "golf hotel india"];
  const subsets = (of: string[]) => Array.from({ length: 2 ** of.length }, (_, n) => of.filter((_, i) => n & (1 << i)));
  const as = (teams: string[]) => ({ mode: "github" as const, login: "x", teams: new Set(teams), repoAccess: true, canWrite: true });

  // A hundred seeds, ten to a test: run in one, they took a minute on a slow runner, and their time
  // grows with the runner's. Each test starts from its own copy of the example (`beforeEach`), as no seed
  // reads what another left, and the last test counts what all hundred came to.
  const SEEDS = 100;
  const outcomes = new Map<number, "free" | "refused" | "saved" | "either">();
  describe("a save is refused exactly when it would show someone words the page hides from them", () => {
    it.each(Array.from({ length: SEEDS / 10 }, (_, i) => [i * 10 + 1, i * 10 + 10]))("seeds %i to %i", { timeout: 30_000 }, async (first, last) => {
      const ledger = readFileSync(join(acme.root, "knowledge/services/ledger/index.md"), "utf8");
      for (const acl of ["devex", "sre"]) writeFileSync(join(acme.root, `knowledge/services/ledger/plan-${acl}.md`), ledger.replace(/^id: .*$/m, `id: plan-${acl}`).replace(/^acl: .*$/m, `acl: ${acl}`));
      const users = Object.fromEntries(subsets(TEAMS).map((teams) => [teams.join("-") || "none", { login: teams.join("-") || "none", teams, push: true }]));
      const path = file("own-link");
      const head = readFileSync(join(acme.root, path), "utf8").replace(/\n---\n[^]*$/, "\n---\n");
      for (let seed = first; seed <= last; seed++) {
        const r = rng(seed);
        const pick = <T,>(of: readonly T[]): T => of[Math.floor(r() * of.length)]!;
        const part = () => (r() < 0.2 ? pick(LABELS) : r() < 0.2 ? pick(PATHS) : `[${pick(LABELS)}](${pick(TARGETS)})`);
        const line = () => `See ${Array.from({ length: pick([1, 1, 2, 2, 3]) }, part).join(" and ")}.`;
        const before = `# Own words\n\n${line()}\n\n${line()}\n\n${LAST}\n`;
        // Half the time the branch has another version by the save, which this tab wasn't shown.
        const now = r() < 0.5 ? before : r() < 0.5 ? before.replace(LAST, `${line()}\n\n${LAST}`) : `# Own words\n\n${line()}\n\n${LAST}\n`;
        const added = line();
        const after = now.replace(LAST, added);
        writeFileSync(join(acme.root, path), head + before);
        const opened = pick(subsets(TEAMS).filter((t) => t.length > 1));
        // Now and then they've left a team by the save: what this tab was shown, it was shown.
        const editor = r() < 0.7 ? opened : opened.filter((t) => t !== pick(opened));
        const login = opened.join("-");
        const accounts = { ...users };
        gh = new FakeGitHub("acme/knowledge", "acme", accounts, acme.root);
        const s = service(login);
        await open(s, "own-link");
        accounts[login] = { login, teams: editor, push: true };
        if (now !== before) gh.push("main", path, head + now);
        const said = await s.proposeEdit(edit("own-link", added)).then(() => "saved", (e: Error) => e.message);
        const repo = loadRepo(acme.root);
        // The checks below ask the same few texts of the same readers over and over: each is redacted once.
        const asked = new Map<string, string[]>();
        const labels = (text: string, teams: string[]) => {
          const key = JSON.stringify([text, teams]);
          if (!asked.has(key)) asked.set(key, LABELS.filter((l) => redactLinks(text, path, repo, as(teams)).includes(l)));
          return asked.get(key)!;
        };
        // What either version shows the editor and keeps from `teams`: what the save could tell them.
        const kept = (teams: string[]) => [[before, opened] as const, [now, editor] as const].flatMap(([text, seen]) => labels(text, seen).filter((l) => !labels(text, teams).includes(l)));
        // Where nothing it was shown is kept from anyone, the session is held to nothing, as before.
        const holds = redactLinks(before, path, repo, as(opened)) !== redactLinks(before, path, repo, as([]));
        const leaks = subsets(TEAMS).flatMap((teams) => labels(after, teams).filter((l) => kept(teams).includes(l) && !labels(now, teams).includes(l)));
        const what = JSON.stringify({ seed, opened, editor, before, now, added, leaks });
        if (!holds) {
          expect(said, what).toBe("saved");
          outcomes.set(seed, "free");
        } else if (leaks.length) {
          expect(said, what).toContain("hides from them");
          outcomes.set(seed, "refused");
        } else if (redactLinks(added, path, repo, as(editor)) === added && !PATHS.some((p) => (before + now).includes(p))) {
          expect(said, what).toBe("saved");
          outcomes.set(seed, "saved");
        } else outcomes.set(seed, "either"); // a line the editor isn't shown whole counts as shown to all, and every word beside a path as hidden with it
      }
    });

    it("over all of them, both refused and saved more than ten times", () => {
      const count = { refused: 0, saved: 0, either: 0 };
      for (const o of outcomes.values()) if (o !== "free") count[o]++;
      expect([outcomes.size, count.refused > 10, count.saved > 10], JSON.stringify(count)).toEqual([SEEDS, true, true]);
    });
  });
});

describe("what still can't be carried out", () => {
  const REFUSED = { code: "forbidden", message: "this session read pages restricted to @acme/security; propose_edit can only target pages with the same audience (this page is `internal`)" };
  const plain = { id: "rb-deploy-prod", append: "One more step.", reason: "r" };

  it("words of one page into another, whichever is opened first, and it's said when the other opens", async () => {
    for (const order of [["own-link", "rb-deploy-prod"], ["rb-deploy-prod", "own-link"]]) {
      const s = service("sam");
      for (const id of order) await open(s, id);
      expect(await failure(s.proposeEdit(plain))).toEqual(REFUSED);
      expect(await open(s, "rb-deploy-prod")).toMatchObject({ blocked_by: ["security"] });
      // The page that names it can still be saved: the other named nothing.
      await s.proposeEdit(edit("own-link", "Then stop."));
    }
  });

  it("a restricted page read in the same tab, or one page's words into another that names the same team", async () => {
    const read = service("sam");
    await open(read, "own-link");
    await read.uiPage({ id: "rb-rotate-db-creds" });
    expect(await failure(read.proposeEdit(edit("own-link", "Then stop.")))).toEqual(REFUSED);
    expect(await open(read, "own-link")).toMatchObject({ blocked_by: ["security"] });
    const both = service("sam");
    await open(both, "own-link");
    await open(both, "own-url");
    expect(await failure(both.proposeEdit(edit("own-link", "Then stop.")))).toEqual(REFUSED);
    expect(await failure(both.proposeEdit(edit("own-url", "Then stop.")))).toEqual(REFUSED);
  });

  it("a list that shows a restricted page", async () => {
    const s = service("sam");
    await s.uiPages({});
    expect(await open(s, "own-link")).toMatchObject({ blocked_by: ["security"] });
    expect(await failure(s.proposeEdit(edit("own-link", "Then stop.")))).toEqual(REFUSED);
  });

  it("a new page made from it", async () => {
    const s = service("sam");
    await open(s, "own-link");
    expect(await failure(s.draftPage({ type: "runbook", title: "Copied", owner_team: "platform", body: "# Copied\n", reason: "r" }))).toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") });
  });
});

describe("in a folder with no GitHub, where a change waits on the page", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => cleanups.splice(0).forEach((c) => c()));
  const DEPLOY = "knowledge/runbooks/deploy-production.md";
  const COPY = ".knowledge/verified/rb-deploy-prod.md";
  /** A folder whose deploy page links to security's, for a person on platform and security. */
  function folder(text = `Keys: [${LABEL}](${TO}).`) {
    const copy = copyAcme();
    const home = mkdtempSync(join(tmpdir(), "docsworth-own-words-"));
    cleanups.push(copy.cleanup, () => rmSync(home, { recursive: true, force: true }));
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: join(home, "config"), HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
    writeFileSync(join(home, "gitconfig"), "");
    mkdirSync(join(home, "config", "docsworth"), { recursive: true });
    writeFileSync(localFilePath(env), `name: Sam\nrepos:\n  - path: ${copy.root}\n    teams: [platform, security]\n`);
    const abs = (rel: string) => join(copy.root, rel);
    writeFileSync(abs(DEPLOY), `${readFileSync(abs(DEPLOY), "utf8")}\n${text}\n`);
    const tab = () => {
      const s = new KnowledgeService(copy.root, IdentityProvider.fromEnv(loadConfig(copy.root), env, {}, copy.root), () => NOW);
      s.surface = "http";
      cleanups.push(() => s.close());
      return s;
    };
    return { abs, tab, read: (rel: string) => readFileSync(abs(rel), "utf8") };
  }
  const id = "rb-deploy-prod";

  it("the page can be edited, and again, and the words its verified version keeps are held to", async () => {
    const f = folder();
    const s = f.tab();
    await open(s, id);
    await s.proposeEdit({ id, edits: [{ old: `[${LABEL}](${TO})`, new: "ask the owner" }], reason: "r" });
    // A new tab, shown the verified version beside the file: its text is the page's own too.
    const again = f.tab();
    const page = await open(again, id);
    expect(page).not.toHaveProperty("blocked_by");
    expect(page.content).not.toContain(LABEL);
    expect(JSON.stringify((page as { verified?: unknown }).verified)).toContain(LABEL);
    expect(await failure(again.proposeEdit({ id, append: "Then the vault drill.", reason: "r" }))).toMatchObject(words("vault drill"));
    await again.proposeEdit({ id, append: "Then stop.", reason: "r" });
    expect(f.read(DEPLOY)).toContain("Then stop.");
    // And no other page: the version waiting named security's.
    expect(await failure(again.proposeEdit({ id: "rb-rollback-deploy", append: "x", reason: "r" }))).toMatchObject({ message: expect.stringContaining("this session read pages restricted to @acme/security") });
  });

  it("a restricted page it supersedes marks the tab with no change waiting too: the page's details name it", async () => {
    const f = folder("More.");
    writeFileSync(f.abs(DEPLOY), f.read(DEPLOY).replace(/^supersedes: .*$/m, "supersedes: [rb-rotate-db-creds]"));
    const s = f.tab();
    const page = await open(s, id);
    expect(page).toMatchObject({ supersedes: ["rb-rotate-db-creds"] });
    expect(page).not.toHaveProperty("verified"); // the premise: nothing waits
    expect(page).not.toHaveProperty("blocked_by");
    expect(await failure(s.proposeEdit({ id: "rb-rollback-deploy", append: "x", reason: "r" }))).toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") });
    expect(await failure(s.proposeEdit({ id, append: "It replaces rb-rotate-db-creds.", reason: "r" }))).toMatchObject({ message: expect.stringContaining("people not on @acme/security words that `rb-deploy-prod` hides from them") });
    await s.proposeEdit({ id, append: "Two.", reason: "r" });
  });

  it("a restricted page only its verified version supersedes marks the tab: the change that waits shows it", async () => {
    const f = folder("More.");
    writeFileSync(f.abs(DEPLOY), f.read(DEPLOY).replace(/^supersedes: .*$/m, "supersedes: [rb-rotate-db-creds]"));
    await f.tab().proposeEdit({ id, append: "One.", reason: "r" });
    writeFileSync(f.abs(DEPLOY), f.read(DEPLOY).replace(/^supersedes: .*$/m, "supersedes: []"));
    const s = f.tab();
    const page = await open(s, id);
    expect(page).toMatchObject({ supersedes: [], verified: { change: { before: { fields: { supersedes: ["rb-rotate-db-creds"] } } } } });
    expect(await failure(s.proposeEdit({ id: "rb-rollback-deploy", append: "x", reason: "r" }))).toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") });
  });

  it("with a restricted page it supersedes too, whose id isn't written elsewhere", async () => {
    const f = folder("More.");
    writeFileSync(f.abs(DEPLOY), f.read(DEPLOY).replace(/^supersedes: .*$/m, "supersedes: [rb-rotate-db-creds]"));
    await f.tab().proposeEdit({ id, append: "One.", reason: "r" });
    const s = f.tab();
    expect(await open(s, id)).not.toHaveProperty("blocked_by");
    expect(await failure(s.proposeEdit({ id, append: "It replaces rb-rotate-db-creds.", reason: "r" }))).toMatchObject({ message: expect.stringContaining("people not on @acme/security words that `rb-deploy-prod` hides from them") });
    await s.proposeEdit({ id, append: "Two.", reason: "r" });
  });

  it("a comment can be made on it", async () => {
    const f = folder();
    const s = f.tab();
    await open(s, id);
    await s.uiComment({ id, action: "add", text: "Is this right?" });
    expect(await failure(s.uiComment({ id, action: "add", text: "Is the vault drill on?" }))).toMatchObject(words("vault drill"));
  });
});

describe("own-words against redaction itself", () => {
  const { repo, cleanup } = fuzzRepo();
  const wordsIn = (text: string) => new Set(text.normalize("NFKC").toLowerCase().replace(/\p{Cf}/gu, "").match(/[\p{L}\p{N}\p{M}]+/gu) ?? []);
  // What isn't held: a word that says nothing alone, an article, and the label a drawn image is given.
  const UNHELD = [...SAYS_NOTHING, "a", "an", "the", "image"];

  it("reads a page of many hidden links in time that grows with the page", { timeout: 60_000 }, () => {
    const page = (n: number) => Array.from({ length: n }, (_, i) => `- [alpha${i} bravo${i} charlie${i} delta${i}](../security/page-${i}.md)`).join("\n");
    expect(hiddenWords(page(9), "").size).toBeGreaterThan(9 * 2); // the premise: each line hides words of its own
    const [large, small] = bestInTurns((t) => hiddenWords(t, ""), [page(4000), page(1000)]);
    expect(large).toBeLessThan(8 * small); // about 4 times; 15 when each line went through all the words before it
  });

  it("holds every word a reader is shown and a lesser one isn't, and none both are", { timeout: 60_000 }, () => {
    const r = rng(7);
    const texts = repo.pages.map((p) => p.path);
    let hidden = 0;
    for (let i = 0; i < 600; i++) {
      const from = repo.pages[Math.floor(r() * repo.pages.length)]!.path;
      const least = FUZZ_IDENTITIES[Math.floor(r() * FUZZ_IDENTITIES.length)]!;
      const who = { ...least, teams: new Set([...least.teams, "security", "payments"]) };
      const text = body(r, from, texts.filter((p) => canSee(repo.byPath.get(p)!, who)), repo.config.knowledge_root);
      const [mine, theirs] = [redactLinks(text, from, repo, who), redactLinks(text, from, repo, least)];
      const runs = hiddenWords(mine, theirs);
      expect([...shownIn(runs, theirs)], text).toEqual([]);
      const held = new Set([...runs].flatMap((run) => run.split(" ")));
      // (An address left to them can spell one percent-encoded: `s%65curity`.)
      const theirWords = new Set([...wordsIn(theirs), ...wordsIn(percentDecoded(theirs)), ...wordsIn(plainText(theirs)), ...UNHELD]);
      const missed = [...wordsIn(plainText(mine))].filter((w) => !theirWords.has(w) && !held.has(w) && ![...w].every((c) => held.has(c)));
      expect(missed, `${text}\n=>\n${theirs}`).toEqual([]);
      if (runs.size) hidden++;
    }
    expect(hidden).toBeGreaterThan(120); // the premise: many of them hide something
  });
  afterEach(cleanup);
});
