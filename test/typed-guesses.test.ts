import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { resetDraftPrPages } from "../src/core/draft-taken.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { pagesStamp } from "../src/core/repo.js";
import { forgetPrFiles, KnowledgeService, type ReadPage, RepoLoader } from "../src/core/service.js";
import { TOOLS } from "../src/core/tool-registry.js";
import { FakeGitHub } from "./fake-github.js";
import { gitAt } from "./git-fixture.js";
import { ACME, acmeOnGitHub, NOW, overHttp, page } from "./helpers.js";
import { DEPLOY } from "./write-path-fixture.js";

// A guess that someone types, at a page they can't see, is answered the same whether the page is there or not.
// Each tool that takes a text, an id or a path is a row, called in two repositories that differ in one thing: the
// names their hidden pages have. In one they're the names guessed. The answers are compared whole: what was said or
// refused, what GitHub was asked for, and a page opened afterwards. Many rows take two steps, since what one call
// writes on the caller's own pull request, the next one judges. A row that differs is in TOLD, with why.

/** The hidden pages' names where the guesses are right, and where they aren't. As many pages, of the same words, either way. */
const RIGHT = { secret: ["knowledge/security/quokka.md", "pol-quokka", "The quokka drill"], beside: ["knowledge/runbooks/numbat.md", "rb-numbat", "Numbat"], alone: ["knowledge/alone/potoroo.md", "pg-potoroo", "Potoroo"] } as const;
const WRONG = { secret: ["knowledge/security/wombat.md", "pol-wombat", "The wombat drill"], beside: ["knowledge/runbooks/bilby.md", "rb-bilby", "Bilby"], alone: ["knowledge/apart/bettong.md", "pg-bettong", "Bettong"] } as const;
const [PATH, ID] = RIGHT.secret;
const URL_TO = `https://github.com/acme/knowledge/blob/main/${PATH}`;

/** A text that holds the guess, on a page in `runbooks/`. */
const FORMS = {
  link: "See [the old guide](../security/quokka.md) first.",
  reference: "See [the old guide][g] first.\n\n[g]: ../security/quokka.md",
  route: "See [the old guide](/security/quokka) first.",
  url: `See ${URL_TO} first.`,
  id: "See pol-quokka first.",
  title: "See The quokka drill first.",
  path: `See ${PATH} first.`,
  relative: "See ../security/quokka.md first.",
  code: `Run \`cat ${PATH}\` first.`,
  site: "See https://docs.example.com/docs/security/quokka first.",
};
type Form = keyof typeof FORMS;
/** With no link around it: redaction takes the line out where the page is there, and has nothing to take where it isn't. */
const WRITTEN_OUT: Form[] = ["path", "relative", "code", "site"];
const SITE_URL = "https://docs.example.com/docs/security/quokka";

/**
 * The rows that differ, by which of their calls, each for a reason in docs/security-model.md ("Guesses"). A text, by
 * its written-out forms alone.
 */
const TOLD: Record<string, number[]> = {
  // Read back from the branch it was written on, a text is redacted as any other.
  "propose_edit edits, then ui_pr_page": [2],
  "propose_edit append, then ui_pr_page": [2],
  "propose_edit description, then ui_pr_page": [2],
  "propose_edit title, then ui_pr_page": [2],
  "propose_edit fields, then ui_pr_page": [2],
  "draft_page, then check_pr": [2],
  "draft_page, then ui_my_changes": [2],
  // A comment can't hold the name of a page its author can't see, and may say that a file is gone.
  report_problem: [1],
  "ui_comment add": [1, 2, 4],
  "ui_comment edit": [3],
  // A name that's taken.
  "a new page's name": [1],
  "a move's destination": [1],
  // The words and the code are the same: only where no hidden page is beside the file is GitHub asked for it.
  "attachments on their own pull request": [2, 3, 4],
};

const words = (n: number, w = "word") => Array.from({ length: n }, (_, i) => `${w}${i}`).join(" ");
const LONG = "knowledge/runbooks/drain.md";
const roots = { right: "", wrong: "" };
const cleanups: (() => void)[] = [];
beforeAll(() => {
  for (const [name, hidden] of [["right", RIGHT], ["wrong", WRONG]] as const) {
    const { root, cleanup } = acmeOnGitHub();
    cleanups.push(cleanup);
    roots[name] = root;
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    write(".knowledge/config.yaml", `${readFileSync(join(root, ".knowledge/config.yaml"), "utf8").trimEnd()}\nsite_url: https://docs.example.com/docs/\npolicy:\n  guests: internal\n${COLLECTION}`);
    for (const [where, owner_team] of [["secret", "security"], ["beside", "platform"], ["alone", "devex"]] as const) {
      const [path, id, title] = hidden[where];
      write(path, page({ id, title, acl: "security", owner_team }, "# A drill\n\nWhere the keys are.\n"));
    }
    const secret = "https://docs.example.com/docs/security";
    write("knowledge/runbooks/names.md", page({ id: "rb-names", title: `As ${secret} says`, type: "runbook", description: `As ${secret} says.`, source_of_truth: secret, supersedes: ["pol-secrets"], fields: { note: `As ${secret} says.`, watchers: [secret], tier: "one" } }, "Do it.\n"));
    write("knowledge/runbooks/links.md", page({ id: "rb-links", title: "Links", type: "runbook" }, "See [the policy](../security/index.md).\n\nDo it.\n"));
    write("knowledge/runbooks/rota.md", page({ id: "rb-rota", title: "Rota", type: "runbook" }, "See [the ledger drill](../services/ledger/index.md) first.\n\nThen go on.\n"));
    write("knowledge/runbooks/literal.md", page({ id: "rb-literal", title: "Literal", type: "runbook" }, "A hidden link reads `[restricted page]`.\n\nThen go on.\n"));
    // A value, and another page that still has it once it's changed (`also_said_in`).
    const limit = (id: string, title: string, text: string) => write(`knowledge/runbooks/${id}.md`, page({ id, title, type: "runbook" }, `${text}\n`));
    limit("rb-limits", "Limits", "Each merchant may send 100 requests per second, with a burst of 200. Over that the API answers `429`.");
    limit("rb-gateway", "Gateway", "- Limit: 100 requests per second per merchant, with a burst of 200.");
    write(LONG, page({ id: "rb-drain", title: "Drain", type: "runbook" }, `${words(400)}\n\nEnd here.\n`));
  }
});
afterAll(() => cleanups.forEach((c) => c()));

/** Someone with no GitHub account, and no clone to look a guess up in. */
const GUEST: Identity = { mode: "github", login: null, guest: { id: "0123456789abcdef", name: "Sam Lee" }, teams: new Set(), repoAccess: true, canWrite: false };

/** Which of the service's methods the rows have called: each tool is one, by its own name. */
const called = new Set<string>();
const methodOf = (tool: string) => tool.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** Calls the service, records what came of it, and gives the answer: undefined for a refusal. */
type Ask = <T>(call: (s: KnowledgeService) => Promise<T>) => Promise<T | undefined>;
type Steps = (ask: Ask, gh: FakeGitHub) => Promise<unknown>;

/** An answer as text, with what differs between two runs of the same call taken out: commits, and the names of branches. */
const plain = (v: unknown) =>
  JSON.stringify(v, null, 1)
    .replace(/"(content|data)": "([A-Za-z0-9+/=]{40,})"/g, (_, k: string, b: string) => `"${k}": ${JSON.stringify(Buffer.from(b, "base64").toString("utf8"))}`)
    .replace(/[0-9a-f]{12,64}|(?<="commit": ")[0-9a-f]{7}(?=")/g, "H")
    .replace(/\d{8}T\d{6}-[0-9a-f]{6}/g, "H");

/** Each folder as it was loaded, by its pages' stamp, and by what the load was asked to keep. */
const loads = new Map<string, () => object>();
/**
 * A loader that has `root` loaded already: no row changes what's in it, and reading it for each call was half of this
 * file's time. What a load gathers as it's asked (titles, tasks, who may see what) starts empty, as in one just made, and
 * so do its comments, which are the loader's. Its pages and their index are the same ones, and so is what's worked out
 * from the pages alone and kept by them, as in a server that answers many.
 */
function loaderOf(root: string, opts: { positions?: boolean } = {}): RepoLoader {
  const loader = new RepoLoader(root, { ...opts, now: () => NOW });
  const key = `${root}|${Boolean(opts.positions)}|${pagesStamp(root, loadConfig(root))}`;
  if (!loads.has(key)) {
    const made = { ...loader.current() } as Record<string, unknown>;
    const gathers = Object.entries(made).filter(([, v]) => v instanceof WeakMap || (v instanceof Map && !v.size)).map(([k, v]) => [k, v instanceof Map ? Map : WeakMap] as const);
    loads.set(key, () => ({ ...made, ...Object.fromEntries(gathers.map(([k, Of]) => [k, new Of()])) }));
  }
  (loader as unknown as { loaded: object }).loaded = loads.get(key)!();
  return loader;
}

interface Said {
  answer: string;
  asked: string;
}
async function answers(root: string, steps: Steps, { http = false, as = "alice" } = {}): Promise<Said[]> {
  resetDraftPrPages();
  forgetPrFiles();
  const users = { alice: { login: "alice", teams: ["platform"], push: true }, pat: { login: "pat", teams: ["payments"], push: true } };
  const gh = new FakeGitHub("acme/knowledge", "acme", users, root);
  // A guest, on a team server whose own account is alice's.
  const client = new GitHubClient(as === "guest" ? "alice" : as, { fetch: gh.fetch, sleep: async () => {} });
  const s =
    as === "guest"
      ? new KnowledgeService(root, { get: async () => GUEST, fresh: async () => GUEST, github: client }, () => NOW, loaderOf(root, { positions: true }))
      : new KnowledgeService(root, new IdentityProvider(loadConfig(root), client), () => NOW, loaderOf(root));
  if (http) overHttp(s);
  const noted = new Proxy(s, { get: (_, name) => (called.add(String(name)), ((v: unknown) => (typeof v === "function" ? v.bind(s) : v))(Reflect.get(s, name, s))) });
  const said: Said[] = [];
  const ask: Ask = async (call) => {
    const from = gh.requests.length;
    // What isn't a refusal of the service's own is a fault of the row's.
    const r = await call(noted).then((ok) => ({ ok }), (e: { code?: string; message: string }) => (e.code ? { refused: e.code, message: e.message } : Promise.reject(e)));
    said.push({ answer: plain(r), asked: plain(gh.requests.slice(from)) });
    return "ok" in r ? r.ok : undefined;
  };
  try {
    await steps(ask, gh);
    await ask((x) => x.uiPage({ id: "glossary" }));
    expect(gh.violations).toEqual([]);
    return said;
  } finally {
    s.close();
  }
}

/** The calls of a row that differ, each by where its answers first do. */
async function told(steps: Steps, how?: { http?: boolean; as?: string }, at = roots): Promise<{ differ: Map<number, string>; right: Said[] }> {
  const [right, wrong] = [await answers(at.right, steps, how), await answers(at.wrong, steps, how)];
  expect(wrong).toHaveLength(right.length);
  const differ = new Map<number, string>();
  right.forEach((r, i) => {
    const w = wrong[i]!;
    const [a, b] = r.answer === w.answer ? [r.asked.split("\n"), w.asked.split("\n")] : [r.answer.split("\n"), w.answer.split("\n")];
    const at = a.findIndex((l, k) => l !== b[k]);
    if (r.answer !== w.answer || r.asked !== w.asked) differ.set(i + 1, `${r.answer === w.answer ? "asked of GitHub, " : ""}there: ${a[at]} / not there: ${b[at]}`);
  });
  return { differ, right };
}
/** Holds a row, by each form of its text, to the calls TOLD says. */
async function hold(name: string, forms: Record<string, Steps>, how?: { http?: boolean; as?: string }): Promise<Said[][]> {
  const all: Said[][] = [];
  for (const [form, steps] of Object.entries(forms)) {
    const { differ, right } = await told(steps, how);
    all.push(right);
    if (TOLD[name] && (form === "" || WRITTEN_OUT.includes(form as Form))) expect([...differ.keys()], `${name}, ${form}`).toEqual(TOLD[name]);
    else expect(Object.fromEntries(differ), `${name}, ${form}`).toEqual({});
  }
  return all;
}

const E = { id: "rb-deploy-prod", reason: "why" };
const PR = { ...E, pr_number: 1 };
const LAST = "p99 latency stays within 10% of the previous version.";
const LISTS = "supersedes: [rb-deploy-legacy]";
/** The runbooks are a collection, whose fields are page text as any other. */
const COLLECTION = "collections:\n  - folder: runbooks\n    fields:\n      note: { type: text }\n      watchers: { type: list }\n      tier: { type: select, options: [one, two] }\n";
const D = { type: "runbook" as const, title: "Unplug a rack", owner_team: "platform", body: "# Unplug a rack\n\nDo it.\n", reason: "why" };
const deploy = readFileSync(join(ACME, DEPLOY), "utf8");
const whole = (t: string) => `# Deploy to production\n\nAll of it anew. ${t}\n`;
const line = (t: string) => t.split("\n")[0]!;
const asked = (t: string) => t.replace(/^(?:See|Run) /, "").replace(/ first\.[^]*$/, "");

/** What puts the guess on the caller's own open pull request, #1. */
const WRITES: Record<string, (t: string) => Steps> = {
  edits: (t) => (ask) => ask((s) => s.proposeEdit({ ...E, edits: [{ old: LAST, new: `${LAST} ${t}` }] })),
  append: (t) => (ask) => ask((s) => s.proposeEdit({ ...E, append: t })),
  description: (t) => (ask) => ask((s) => s.proposeEdit({ ...E, frontmatter: { description: line(t) } })),
  title: (t) => (ask) => ask((s) => s.proposeEdit({ ...E, frontmatter: { title: line(t) } })),
  fields: (t) => (ask) => ask((s) => s.proposeEdit({ ...E, frontmatter: { fields: { note: line(t), watchers: [line(t), "sre"] } } })),
  "a field of no use": (t) => (ask) => ask((s) => s.proposeEdit({ ...E, edits: [{ old: LISTS, new: `${LISTS}\nx_note: ${JSON.stringify(line(t))}` }] })),
};
/** What's then asked of it. */
const THEN: Record<string, Steps> = {
  edits: (ask) => ask((s) => s.proposeEdit({ ...PR, edits: [{ old: "Post the Shipyard run link", new: "Share the Shipyard run link" }] })),
  "edits that write the placeholder": (ask) => ask((s) => s.proposeEdit({ ...PR, edits: [{ old: "Post the Shipyard run link", new: "[restricted page]" }] })),
  body: (ask) => ask((s) => s.proposeEdit({ ...PR, body: whole("") })),
  "a body that holds the placeholder": (ask) => ask((s) => s.proposeEdit({ ...PR, body: whole("[restricted page]") })),
  content: (ask) => ask((s) => s.proposeEdit({ ...PR, content: deploy.replace(LAST, "Again.") })),
  polish: (ask) => ask((s) => s.proposeEdit({ ...PR, polish: true, edits: [{ old: "Post the Shipyard run link in", new: "Post the Shipyard run's link in" }] })),
  append: (ask) => ask((s) => s.proposeEdit({ ...PR, append: "And more." })),
  description: (ask) => ask((s) => s.proposeEdit({ ...PR, frontmatter: { description: "Another." } })),
  title: (ask) => ask((s) => s.proposeEdit({ ...PR, frontmatter: { title: "Another" } })),
  fields: (ask) => ask((s) => s.proposeEdit({ ...PR, frontmatter: { fields: { note: "Another", watchers: null, tier: "two" } } })),
  ui_page_prs: (ask) => ask((s) => s.uiPagePrs({ id: E.id })),
  ui_my_changes: (ask) => ask((s) => s.uiMyChanges({ all: true, reviews: true })),
  check_pr: (ask) => ask((s) => s.checkPr({ pr_number: 1 })),
  ui_pr_page: (ask) => ask((s) => s.uiPrPage({ id: E.id, pr_number: 1 })),
};

const TEXT: Record<string, (t: string) => Steps> = {
  "propose_edit edits": WRITES.edits!,
  "propose_edit append": WRITES.append!,
  "propose_edit description": WRITES.description!,
  "propose_edit title": WRITES.title!,
  "propose_edit fields": WRITES.fields!,
  "propose_edit body": (t) => (ask) => ask((s) => s.proposeEdit({ ...E, body: whole(t) })),
  "propose_edit content": (t) => (ask) => ask((s) => s.proposeEdit({ ...E, content: deploy.replace(LAST, t) })),
  "propose_edit polish": (t) => (ask) => ask((s) => s.proposeEdit({ ...E, polish: true, edits: [{ old: LAST, new: `${LAST} ${t}` }] })),
  "propose_edit reason": (t) => (ask) => ask((s) => s.proposeEdit({ ...E, append: "More.", reason: t })),
  "propose_edit move_to": (t) => (ask) => ask((s) => s.proposeEdit({ ...E, move_to: "runbooks/ship/it.md", edits: [{ old: LAST, new: `${LAST} ${t}` }] })),
  "propose_edit on a page that hides a link": (t) => (ask) => ask((s) => s.proposeEdit({ id: "index", reason: "why", edits: [{ old: "Start here.", new: `Start here. ${t}` }], frontmatter: { description: line(t) } })),
  "propose_edit, much longer": (t) => async (ask) => {
    // More by half than the page has as they know it, less a few words: with their own long line not counted, it would be asked what to cut.
    await ask((s) => s.proposeEdit({ id: "rb-drain", reason: "why", edits: [{ old: "End here.", new: `End here. ${line(t)} ${words(40, "own")}` }] }));
    for (const more of [215, 400]) await ask((s) => s.proposeEdit({ id: "rb-drain", reason: "why", pr_number: 1, edits: [{ old: "word0 ", new: `word0 ${words(more, "new")} ` }] }));
  },
  "draft_page body": (t) => (ask) => ask((s) => s.draftPage({ ...D, body: `# Unplug a rack\n\n${t}\n` })),
  "draft_page, close to a page": (t) => (ask) => ask((s) => s.draftPage({ ...D, title: "Deploying to production", body: `${deploy.split("---\n").slice(2).join("---\n")}\n${t}\n` })),
  "draft_page fields": (t) => (ask) => ask((s) => s.draftPage({ ...D, title: line(t), description: line(t), fields: { note: line(t), watchers: [line(t)] }, reason: t })),
  "draft_page, then another in its pull request, and what it replaces": (t) => async (ask) => {
    const d = await ask((s) => s.draftPage({ ...D, title: line(t), description: line(t), body: `# x\n\n${t}\n` }));
    await ask((s) => s.draftPage({ ...D, pr_number: 1 }));
    await ask((s) => s.proposeEdit({ id: String(d!.id), pr_number: 1, reason: "why", frontmatter: { supersedes: { add: ["rb-deploy-legacy"] } } }));
  },
  "draft_page, then a new text for it": (t) => (ask) =>
    ask(async (s) => {
      const d = await s.draftPage({ ...D, body: "# x\n\nFirst.\n" });
      return s.proposeEdit({ id: d.id, pr_number: d.pr_number, reason: "why", body: `# x\n\n${t}\n` });
    }),
  "draft_page, then check_pr": (t) => async (ask) => {
    await ask((s) => s.draftPage({ ...D, title: line(t), body: `# x\n\n${t}\n` }));
    await ask((s) => s.checkPr({ pr_number: 1 }));
  },
  "draft_page, then ui_my_changes": (t) => async (ask) => {
    await ask((s) => s.draftPage({ ...D, title: line(t), body: `# x\n\n${t}\n` }));
    await ask((s) => s.uiMyChanges({ all: true, reviews: true }));
  },
  report_problem: (t) => (ask) => ask((s) => s.reportProblem({ id: E.id, text: t })),
  "ui_comment add": (t) => async (ask) => {
    await ask((s) => s.uiComment({ id: E.id, action: "add", text: t }));
    await ask((s) => s.uiComments({ id: E.id, all: true }));
    await ask((s) => s.uiForYou({ all: true }));
    await ask((s) => s.uiOverview({ comments_all: true }));
  },
  "ui_comment edit": (t) => async (ask) => {
    const c = await ask((s) => s.uiComment({ id: E.id, action: "add", text: "Hm." }));
    const v = await ask((s) => s.uiComments({ id: E.id }));
    await ask((s) => s.uiComment({ id: E.id, action: "edit", comment: c!.comment, seen: (v!.threads[0] as { seen: string }).seen, text: t }));
  },
  search: (t) => async (ask) => {
    await ask((s) => s.search({ query: asked(t) }));
    await ask((s) => s.search({ query: `deploy ${t}`, include_stale: true }));
  },
  ui_search: (t) => async (ask) => {
    await ask((s) => s.uiSearch({ query: asked(t) }));
    await ask((s) => s.uiSearch({ query: `deploy ${t}`, include_stale: true }));
  },
  "list, by a field": (t) => async (ask) => {
    for (const fields of [{ note: line(t) }, { watchers: asked(line(t)) }, { tier: line(t) }, { [asked(line(t))]: "x" }]) await ask((s) => s.list({ fields }));
  },
  "ui_folder, by a field": (t) => async (ask) => {
    for (const where of [{ note: line(t) }, { watchers: asked(line(t)) }, { [asked(line(t))]: "x" }] as Record<string, string>[]) await ask((s) => s.uiFolder({ path: "runbooks", all: true, where, view: `view--is-${asked(line(t))}--${line(t)}--board-tier` }));
  },
  ui_copy_links: (t) => (ask) => ask((s) => s.uiCopyLinks({ path: DEPLOY, type: "guide", body: t })),
};

type Call = (s: KnowledgeService) => Promise<unknown>;
const each = <T>(xs: readonly T[], call: (x: T) => Call): Steps => async (ask) => {
  for (const x of xs) await ask(call(x));
};
const calls = (...xs: Call[]) => each(xs, (x) => x);
/** What a tool that takes a page's id needs beside it. */
const BESIDE: Record<string, object> = {
  propose_edit: { append: "x", reason: "why" },
  report_problem: { text: "x" },
  ui_comment: { action: "add", text: "x" },
  ui_followed: { version: "x" },
  ui_source_change: { source: 0 },
  ui_pr_page: { pr_number: 1 },
  ui_attachment: { src: "x.png" },
  ui_restore: { at: "a".repeat(40), reason: "why", version: "v" },
};
const byId = (http: boolean) => TOOLS.filter((t) => t.auditFields.includes("id") && !t.local && (t.surface === "http") === http).map((t): Call => (s) => (s as unknown as Record<string, (args: object) => Promise<unknown>>)[methodOf(t.name)]!({ id: ID, ...BESIDE[t.name] }));
const FOLDERS = ["security", "security/quokka", "security/quokka.md", "alone"];
/** The guess as an argument of its own: an id, a path, a folder. */
const NAMED: Record<string, Steps> = {
  "an agent's tools, by id": calls(
    ...byId(false),
    (s) => s.read({ id: PATH }),
    (s) => s.proposeEdit({ ...PR, id: ID, append: "x" }),
    (s) => s.proposeEdit({ ...E, frontmatter: { supersedes: { add: [ID] } } }),
    (s) => s.proposeEdit({ ...E, frontmatter: { supersedes: { remove: [ID] } } }),
    (s) => s.proposeEdit({ ...E, content: deploy.replace(LISTS, `supersedes: [${ID}]`) }),
    (s) => s.draftPage({ ...D, supersedes: [ID] }),
  ),
  "ui_ tools, by id": calls(...byId(true), (s) => s.uiGraph({ around: ID }), (s) => s.uiTitles({ ids: [ID, "index"] }), (s) => s.uiTitles({ current: ID, changes: true }), (s) => s.uiTree({ current: ID })),
  "ui_ tools that take no page": calls((s) => s.uiCapabilities(), (s) => s.uiOverview({}), (s) => s.uiFilters({ all: true }), (s) => s.uiDeadLinks({ all: true }), (s) => s.uiSourceChanges({ all: true }), (s) => s.uiTasks({ all: true }), (s) => s.uiTemplates(), (s) => s.stale({ owner_team: "security" }), (s) => s.uiMyChanges({ all: true, reviews: true })),
  list: each(FOLDERS, (path) => (s) => s.list({ path })),
  ui_tree: each(FOLDERS, (path) => (s) => s.uiTree({ path })),
  ui_folder: each(FOLDERS, (path) => (s) => s.uiFolder({ path })),
  ui_pages: each(FOLDERS, (path) => (s) => s.uiPages({ path })),
  "ui_search folder": each(FOLDERS, (folder) => (s) => s.uiSearch({ query: "deploy", folder })),
  "ui_move_folder from": each(FOLDERS, (from) => (s) => s.uiMoveFolder({ from, to: "elsewhere" })),
  "ui_move_folder to": each(FOLDERS, (to) => (s) => s.uiMoveFolder({ from: "onboarding", to })),
  ui_link_check: each([PATH, RIGHT.beside[0]], (path) => (s) => s.uiLinkCheck({ paths: [path, "knowledge/index.md"] })),
  "search, for a file": each([PATH, "security/quokka.md", "quokka.md", "security/quokka.assets/plan.png", "/security/quokka", "quokka"], (query) => (s) => s.search({ query })),
  "ui_search, for a file": each([PATH, "security/quokka.md", "quokka.md", "security/quokka.assets/plan.png", "/security/quokka", "quokka", "quoka"], (query) => (s) => s.uiSearch({ query })),
  "a file that a page describes": calls(
    (s) => s.proposeEdit({ ...E, frontmatter: { sources: { add: [{ path: PATH }] } } }),
    (s) => s.proposeEdit({ ...E, frontmatter: { sources: { remove: [{ path: PATH }] } } }),
    (s) => s.draftPage({ ...D, sources: [{ path: PATH }] }),
  ),
  "a file they said it describes, then changed": async (ask) => {
    const sources = `${LISTS}\nsources:\n  - repo: acme/knowledge\n    path: ${PATH}\n    commit: ${"a".repeat(40)}`;
    await ask((s) => s.proposeEdit({ ...E, edits: [{ old: LISTS, new: sources }] }));
    await ask((s) => s.proposeEdit({ ...PR, frontmatter: { sources: { remove: [{ path: PATH }] } } }));
    await ask((s) => s.proposeEdit({ ...PR, content: deploy.replace(LAST, "Again.") }));
  },
  "where its truth lives, then changed": async (ask) => {
    for (const [i, url] of [URL_TO, SITE_URL].entries()) {
      await ask((s) => s.draftPage({ ...D, source_of_truth: url, source_url: url }));
      await ask((s) => s.proposeEdit({ ...E, frontmatter: { source_of_truth: url } }));
      await ask((s) => s.proposeEdit({ ...E, pr_number: 2 * i + 2, frontmatter: { source_of_truth: "page" } }));
    }
  },
  "a page they said it replaces, then a new file, and taken off": async (ask) => {
    await ask((s) => s.proposeEdit({ ...E, edits: [{ old: LISTS, new: `supersedes: [rb-deploy-legacy, ${ID}]` }] }));
    await ask((s) => s.proposeEdit({ ...PR, content: deploy.replace(LISTS, `supersedes: [${ID}]`) }));
    await ask((s) => s.proposeEdit({ ...PR, frontmatter: { supersedes: { remove: [ID] } } }));
    await ask((s) => s.proposeEdit({ ...E, edits: [{ old: LISTS, new: `supersedes: [rb-deploy-legacy, ${ID}]` }], frontmatter: { supersedes: { remove: [ID] } } }));
  },
  "a page their own draft says it replaces, taken off": async (ask, gh) => {
    const d = (await ask((s) => s.draftPage(D))) as { id: string; path: string; branch: string };
    gh.push(d.branch, d.path, gh.file(d.path, d.branch)!.replace("review_every: 90d\n", `review_every: 90d\nsupersedes: [${ID}]\n`));
    await ask((s) => s.proposeEdit({ id: d.id, pr_number: 1, reason: "why", frontmatter: { supersedes: { remove: [ID] } } }));
  },
  "attachments on their own pull request": async (ask) => {
    const srcs = ["../security/quokka.assets/plan.png", "../alone/plan.png", "../alone/potoroo.assets/plan.png"];
    await ask((s) => s.proposeEdit({ ...E, append: srcs.map((src) => `![plan](${src})`).join("\n") }));
    for (const src of srcs) await ask((s) => s.uiAttachment({ id: E.id, pr_number: 1, src }));
  },
  "a link that a move can't write": async (ask) => {
    for (const dest of ["../security%2Fquokka.md", "../security/%71uokka%2Emd", "../security/x%2F../quokka.md", "../security/quokka%252Emd"])
      await ask((s) => s.proposeEdit({ ...E, move_to: "runbooks/ship/it.md", edits: [{ old: LAST, new: `${LAST} See [the guide](${dest}).` }] }));
  },
  "a new page's name": each(["Numbat", "Potoroo"], (title) => (s) => s.draftPage({ ...D, title })),
  "a move's destination": each(["runbooks/numbat.md", "security/quokka.md"], (move_to) => (s) => s.proposeEdit({ ...E, move_to })),
};

const http = (name: string) => ({ http: /^ui_|^attachments/.test(name) });
const by = (steps: (t: string) => Steps, forms = Object.keys(FORMS) as Form[]) => Object.fromEntries(forms.map((form) => [form, steps(FORMS[form])]));

describe("a guess at a page the caller can't see is answered as one at no page", () => {
  it.each(Object.keys(TEXT))("%s", async (name) => {
    await hold(name, by(TEXT[name]!), http(name));
  }, 60_000);

  it.each(Object.keys(WRITES).flatMap((w) => Object.keys(THEN).map((t) => [w, t] as const)))("propose_edit %s, then %s", async (w, t) => {
    const all = await hold(`propose_edit ${w}, then ${t}`, by((text) => async (ask, gh) => (await WRITES[w]!(text)(ask, gh), await THEN[t]!(ask, gh)), ["link", "path"]));
    // And what they wrote themselves refuses nothing: only the placeholder is, whatever they wrote.
    for (const [first, second] of all) expect([first!.answer.startsWith('{\n "ok"'), second!.answer.startsWith('{\n "ok"')]).toEqual([true, !t.includes("placeholder")]);
  }, 60_000);

  it.each(Object.keys(NAMED))("%s", async (name) => {
    await hold(name, { "": NAMED[name]! }, http(name));
  }, 60_000);

  // Nothing at all is told to a guest: the reasons in TOLD are all that the caller could look the guess up. By the rows of the tools
  // they have; they're refused the others before anything's looked at (guests-views.test.ts).
  const guestForms = { ...FORMS, "another site": `See [the old guide](https://wiki.example.org/${PATH}) first.`, "another site, written out": `See https://wiki.example.org/${PATH} first.`, "on GitHub, written out": `See ${URL_TO} first.` };
  it.each(["ui_comment add", "ui_comment edit", "ui_search", "ui_folder, by a field"])("as a guest: %s", async (name) => {
    for (const [form, t] of Object.entries(guestForms)) expect(Object.fromEntries((await told(TEXT[name]!(t), { http: true, as: "guest" })).differ), `${name}, ${form}`).toEqual({});
  }, 60_000);
  it.each(["ui_ tools, by id", "ui_ tools that take no page", "ui_tree", "ui_folder", "ui_pages", "ui_search folder", "ui_search, for a file"])("as a guest: %s", async (name) => {
    expect(Object.fromEntries((await told(NAMED[name]!, { http: true, as: "guest" })).differ)).toEqual({});
  }, 60_000);

  it("and a guest's comment is taken with the guess written out, and refused with it linked, whether or not it's right", async () => {
    const add = (t: string): Steps => (ask) => ask((s) => s.uiComment({ id: E.id, action: "add", text: t }));
    const said: Record<string, string> = {};
    for (const [form, t] of Object.entries(guestForms)) {
      const { right } = await told(add(t), { http: true, as: "guest" });
      said[form] = /"ok"/.test(right[0]!.answer) ? "taken" : JSON.parse(right[0]!.answer).message;
    }
    const refused = "one of this comment's links names no page you can see: fix it or take it out";
    // An address in the repository is a link to a page of it, as one written in brackets is. The rest is words.
    expect(said).toEqual({ link: refused, reference: refused, route: refused, url: refused, id: "taken", title: "taken", path: "taken", relative: "taken", code: "taken", site: "taken", "another site": "taken", "another site, written out": "taken", "on GitHub, written out": refused });
  }, 60_000);

  it("beside the words that a page hides from others, which the caller can see", async () => {
    const all = await hold(
      "pat",
      by((t) => async (ask) => {
        const own = { id: "rb-rota", reason: "why" };
        const say = (text: string, more = {}) => ask((s) => s.proposeEdit({ ...own, edits: [{ old: "Then go on.", new: text }], ...more }));
        await ask((s) => s.uiPage({ id: "rb-rota" }));
        await say(`${line(t)} The ledger drill.`);
        await say(`Then go on. ${t}`);
        await say("The ledger drill, then.", { pr_number: 1 });
        await say("Then go on now.", { pr_number: 1 });
        await ask((s) => s.proposeEdit({ ...own, reason: `The ledger drill. ${t}`, append: "x" }));
        await ask((s) => s.uiComment({ id: "rb-rota", action: "add", text: `${line(t)} The ledger drill.` }));
      }),
      { http: true, as: "pat" },
    );
    for (const said of all) expect(said.map((x) => /"refused": "forbidden"/.test(x.answer))).toEqual([false, true, false, true, false, true, true, false]);
  }, 60_000);

  it("beside a value they change, which another page still has", async () => {
    const raise = { id: "rb-limits", reason: "why" };
    const all = await hold(
      "a value that another page still has",
      by((t) => async (ask) => {
        await ask((s) => s.proposeEdit({ ...raise, edits: [{ old: "send 100 requests", new: `send 250 requests (${asked(line(t))})` }] }));
        await ask((s) => s.proposeEdit({ ...raise, append: t }));
        await ask((s) => s.proposeEdit({ ...raise, pr_number: 2, edits: [{ old: "send 100 requests", new: "send 250 requests" }] }));
      }),
    );
    // Told each time, whatever they wrote beside it.
    for (const said of all) expect(said.map((x) => x.answer.includes('"also_said_in"'))).toEqual([true, false, true, false]);
  }, 60_000);

  it("where the page itself writes out what stands for a hidden link, which a whole new text may keep and not move", async () => {
    const own = { id: "rb-literal", reason: "why" };
    const LITERAL = "A hidden link reads `[restricted page]`.";
    const texts = {
      "the line they were shown in place of their own, and the page's gone": "Then go on.\n\n[restricted page]\n",
      "the page's line, reworded": "It reads `[restricted page]`.\n",
      "the page's line, twice": `${LITERAL}\n\n${LITERAL}\n`,
      "the page's line, moved": `Go on now.\n\n${LITERAL}\n`,
      "neither": "Go on now.\n",
    };
    const file = page({ id: "rb-literal", title: "Literal", type: "runbook" }, "");
    const all = await hold(
      "a page that writes out the placeholder",
      by((t) => async (ask) => {
        await ask((s) => s.proposeEdit({ ...own, append: t }));
        await ask((s) => s.proposeEdit({ ...own, pr_number: 1, content: `${file}Then go on.\n\n[restricted page]\n` }));
        for (const body of Object.values(texts)) await ask((s) => s.proposeEdit({ ...own, pr_number: 1, body }));
      }, ["link", "path"]),
    );
    const refused = all.map((said) => said.slice(1, 7).map((x) => /"refused": "invalid"[^]*the proposal contains `\[restricted page\]`/.test(x.answer)));
    for (const r of refused) expect(r).toEqual([true, true, true, true, false, false]);
  }, 60_000);

  it("in a page's own text, by which of the files it names changed since it was verified, or are gone", async () => {
    // Merged by now. The guess is at a hidden page, and at a file of its own: neither is told of, where another it names is.
    const at = { right: "", wrong: "" };
    for (const name of ["right", "wrong"] as const) {
      const root = (at[name] = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-guess-"))));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      cpSync(roots[name], root, { recursive: true });
      const [path] = (name === "right" ? RIGHT : WRONG).secret;
      const own = path.replace(/\.md$/, ".assets/plan.txt");
      const g = gitAt(root);
      const texts = [...Object.values(FORMS), "Read `knowledge/security/quokka.assets/plan.txt`.", "Run `tools/dump.sh`, then `tools/load.sh`."];
      g.write({ "knowledge/runbooks/merged.md": page({ id: "rb-merged", title: "Merged", type: "runbook" }, `${texts.join("\n\n")}\n`), [own]: "1\n", "tools/dump.sh": "1\n", "tools/load.sh": "1\n" });
      g.commit("2026-10-01");
      g.write({ [path]: `${readFileSync(join(root, path), "utf8")}More.\n`, "tools/dump.sh": "2\n" });
      g.remove(own, "tools/load.sh");
      g.commit("2026-10-20");
    }
    // Only what's said of the files: the page's own text is redacted as any is, and `undated` goes by its lines.
    const gone = async (s: KnowledgeService) => (await s.uiGone({ id: "rb-merged" }) as { files: object[] }).files;
    const toAgents = async (s: KnowledgeService) => (({ names_gone, names_gone_others, note }) => ({ names_gone, names_gone_others, note }))((await s.read({ id: "rb-merged" })) as ReadPage);
    const { differ, right } = await told(calls((s) => s.uiSinceVerified({ id: "rb-merged" }), gone, toAgents), { http: true }, at);
    expect(Object.fromEntries(differ)).toEqual({});
    expect(right.slice(0, 3).map((x) => x.answer.match(/[\w./]+\/(?:dump|load|plan)\.\w+(?=")/g))).toEqual([["tools/dump.sh", "tools/load.sh"], ["tools/load.sh"], ["tools/load.sh"]]);
  }, 60_000);

  it("in every tool there is", () => {
    // `ui_discard` is a folder's alone, by id.
    expect(TOOLS.filter((t) => !t.local && !called.has(methodOf(t.name))).map((t) => t.name)).toEqual([]);
  });
});

describe("what a page hides itself is never written over, on the caller's own pull request too", () => {
  it.each([
    ["a new body", "rb-links", { body: "All of it anew." }, "a whole new `body` or `content` written from your view would overwrite or drop those links"],
    ["a new file", "rb-links", { content: "---\n---\n" }, "a whole new `body` or `content` written from your view would overwrite or drop those links"],
    ["a polish", "rb-links", { polish: true, edits: [{ old: "Do it.", new: "Do this." }] }, "it can't be polished from your view"],
    ["the placeholder", "rb-links", { edits: [{ old: "Do it.", new: "[restricted page]" }] }, "the proposal contains `[restricted page]`"],
    ["a new file, where only its fields name one", "rb-names", { content: "---\n---\n" }, "this page's frontmatter names pages you can't see"],
    ["the title", "rb-names", { frontmatter: { title: "Names" } }, "this page's title links to a page you can't see"],
    ["the description", "rb-names", { frontmatter: { description: null } }, "this page's description links to a page you can't see"],
    ["where its truth lives", "rb-names", { frontmatter: { source_of_truth: null } }, "this page's `source_of_truth` is a page you can't see"],
    ["a page it replaces", "rb-names", { frontmatter: { supersedes: { remove: ["pol-secrets"] } } }, "the page doesn't list a page of that id that you're shown"],
  ])("%s", async (_, id, change, says) => {
    const said = await answers(roots.right, async (ask) => {
      await ask((s) => s.proposeEdit({ id, reason: "why", append: "One more." }));
      await ask((s) => s.proposeEdit({ id, reason: "why", ...change }));
      await ask((s) => s.proposeEdit({ id, reason: "why", pr_number: 1, ...change }));
    });
    expect(said[0]!.answer).toContain('"pr_number": 1');
    for (const x of said.slice(1, 3)) expect(JSON.parse(x.answer)).toEqual({ refused: "invalid", message: expect.stringContaining(says) });
  });
});
