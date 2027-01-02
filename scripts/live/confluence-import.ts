// Live check for `docsworth import confluence:<KEY>`: a real Confluence Cloud space, read with the
// credentials in .env. It prints the real responses' keys before relying on any, then does a dry run,
// a real import into a folder of its own, and a second import, which must write nothing. Reads only:
// every request is a GET. It prints keys, counts and reasons, never a title, a page's text, a person's
// name or a credential. The folder is removed unless `--keep <new dir>` names one for it, to look at
// with `docsworth serve <dir>`: that holds the space's real pages.
//
//   npm run live:confluence-import -- [--space KEY] [--only page]… [--keep dir]
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Confluence, confluenceCredentials } from "../../src/core/confluence.js";
import { readSpace } from "../../src/core/confluence-space.js";
import { confluencePagesIn, importConfluence } from "../../src/core/import.js";
import { lintRepo } from "../../src/core/lint.js";
import { loadRepo } from "../../src/core/repo.js";
import { check, done, missing } from "./env.js";

const args = process.argv.slice(2);
const valuesOf = (name: string) => args.flatMap((a, i) => (a === `--${name}` && args[i + 1] ? [args[i + 1]!] : []));
const need = missing("CONFLUENCE_BASE_URL", "CONFLUENCE_EMAIL", "CONFLUENCE_API_TOKEN");
const key = valuesOf("space")[0] ?? process.env.CONFLUENCE_SPACE_KEY;
if (need.length || !key) {
  console.log(`SKIPPED: set ${[...need, ...(key ? [] : ["CONFLUENCE_SPACE_KEY (or pass --space KEY)"])].join(", ")} in .env`);
  process.exit(0);
}
const only = valuesOf("only");
const keep = valuesOf("keep")[0];
if (keep && existsSync(keep)) {
  console.log(`--keep ${keep} is there already: name a new folder`);
  process.exit(1);
}

const credentials = confluenceCredentials();
const origin = new URL(credentials.baseUrl).origin;
// Every request's host, and whether it had the credentials.
const hosts = new Map<string, number>();
const methods = new Set<string>();
const counted = async (url: string, init: RequestInit = {}) => {
  const at = `${new URL(url).origin} ${new Headers(init.headers).has("authorization") ? "with" : "without"} credentials`;
  hosts.set(at, (hosts.get(at) ?? 0) + 1);
  methods.add(init.method ?? "GET");
  return fetch(url, init);
};
const client = () => new Confluence(credentials, { fetch: counted });

// 1. What real responses hold, before any of it is relied on.
const keys = (o: unknown) => (Array.isArray(o) ? `[${o.length}]` : o && typeof o === "object" ? `{${Object.keys(o).sort().join(",")}}` : typeof o);
const auth = { authorization: `Basic ${Buffer.from(`${credentials.email}:${credentials.token}`).toString("base64")}`, accept: "application/json" };
const base = credentials.baseUrl.replace(/\/(?:wiki\/?)?$/, "");
const look = async (path: string) => {
  const r = await counted(`${base}${path}`, { headers: auth, redirect: "manual" });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, any> };
};
const spaces = await look(`/wiki/api/v2/spaces?keys=${encodeURIComponent(key)}`);
console.log(`spaces: ${spaces.status} ${keys(spaces.body)} results[0] ${keys(spaces.body.results?.[0])}`);
check("the credentials see the space", spaces.status === 200 && spaces.body.results?.length === 1, `HTTP ${spaces.status}`);
const id = spaces.body.results?.[0]?.id as string | undefined;
if (!id) {
  done();
  process.exit();
}
const listed = await look(`/wiki/api/v2/spaces/${id}/pages?limit=3&status=current&status=archived`);
const first = listed.body.results?.[0];
console.log(`pages: ${listed.status} ${keys(listed.body)} results[0] ${keys(first)}`);
if (first) {
  const page = await look(`/wiki/api/v2/pages/${first.id}?body-format=storage&include-labels=true`);
  console.log(`page: ${page.status} ${keys(page.body)} body ${keys(page.body.body)} storage ${keys(page.body.body?.storage)} labels ${keys(page.body.labels)}`);
  const state = await look(`/wiki/api/v2/pages/${first.id}/restriction-state`);
  const older = await look(`/wiki/rest/api/content/${first.id}/restriction/byOperation/read`);
  console.log(`restriction-state: ${state.status} ${keys(state.body)} · byOperation/read: ${older.status} ${keys(older.body)} restrictions ${keys(older.body.restrictions)}`);
  check("one of the two ways to read restrictions answers", state.status === 200 || older.status === 200, `v2 ${state.status}, v1 ${older.status}`);
  if (state.status === 200) check("v2's state is one import knows", ["OPEN", "EDIT_RESTRICTED", "VIEW_RESTRICTED"].includes(state.body.state as string), String(state.body.state));
  const files = await look(`/wiki/api/v2/pages/${first.id}/attachments?limit=3`);
  console.log(`attachments: ${files.status} ${keys(files.body)} results[0] ${keys(files.body.results?.[0])}`);
}
const others = await look(`/wiki/rest/api/search?limit=3&expand=content.ancestors&cql=${encodeURIComponent(`space="${key}" and type in (folder,whiteboard,database,embed,blogpost)`)}`);
console.log(`search: ${others.status} ${keys(others.body)} results[0].content ${keys(others.body.results?.[0]?.content)}`);

// 2. The import, as the command does it.
const made = keep ? resolve(keep) : mkdtempSync(join(tmpdir(), "docsworth-live-confluence-import-"));
try {
  for (const d of [".knowledge", "knowledge"]) mkdirSync(join(made, d), { recursive: true });
  writeFileSync(join(made, ".knowledge/config.yaml"), "format: 1\nknowledge_root: knowledge\ngithub:\n  org: example\n");
  writeFileSync(join(made, "CODEOWNERS"), "/knowledge/ @example/docs\n");
  const run = async (dryRun: boolean) => {
    const opts = { now: new Date(), only, dryRun };
    const c = client();
    const started = Date.now();
    const space = await readSpace(c, key, { only }, confluencePagesIn(made, opts), (line) => console.log(`  ${line.replace(/ in .* \(/, " (")}`));
    try {
      const r = importConfluence(space, made, opts);
      console.log(`${dryRun ? "dry run" : "import"}: ${r.imported.length} pages, ${r.attachments} files, ${r.skipped.length} in already, ${r.left.length} left, ${r.notPicked} not picked; ${c.requests} requests, ${((Date.now() - started) / 1000).toFixed(1)} s`);
      return r;
    } finally {
      space.dispose();
    }
  };
  const dry = await run(true);
  check("the dry run wrote nothing", !existsSync(join(made, "knowledge/confluence")));
  const r = await run(false);
  check("the import did what the dry run said", r.imported.length === dry.imported.length && r.attachments === dry.attachments && r.left.length === dry.left.length);
  const tally = (items: string[]) => [...items.reduce((m, i) => m.set(i, (m.get(i) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);
  // A reason can name a page, in parentheses.
  for (const [why, n] of tally(r.left.map((l) => l.reason.replace(/ \(.*\)/, "")))) console.log(`  left ${n}: ${why}`);
  for (const [why, n] of tally(r.linksLeft.map((l) => l.why))) console.log(`  links left ${n}: ${why}`);
  console.log(`  ${r.confluenceLinks.length} pages still link to Confluence; ${r.unnamed} people not named; macros: ${r.macros.map((m) => `${m.name} ${m.pages}`).join(", ") || "none"}`);
  // How many, and not where: a page's path is its title.
  console.log(`  ${r.secrets.length} lines on ${new Set(r.secrets.map((l) => l.path)).size} pages look like they hold a secret`);
  check("every page reads back as it was written", r.differs.length === 0, `${r.differs.length} differ`);
  const repo = loadRepo(made);
  const wrong = lintRepo(repo, new Date()).diagnostics.filter((d) => d.severity === "error" && d.path.startsWith("knowledge/confluence/"));
  check("every page loads, and lints with no error", repo.pages.length === r.imported.length && !wrong.length, [...new Set(wrong.map((d) => d.rule))].join(", "));
  check("every page is a draft", repo.pages.every((p) => p.status === "draft"));
  const again = await run(false);
  check("a second import finds them all, and writes nothing", again.imported.length === 0 && again.skipped.length === r.imported.length);
} finally {
  if (!keep) rmSync(made, { recursive: true, force: true });
}
for (const [at, n] of [...hosts].sort()) console.log(`requests: ${n} to ${at}`);
check("the credentials went to the site alone", [...hosts.keys()].every((h) => !h.endsWith(" with credentials") || h.startsWith(`${origin} `)));
check("every request was a GET", methods.size === 1 && methods.has("GET"));
if (keep) console.log(`\nkept in ${made}: the space's real pages. Look at them with \`npm run docsworth -- serve ${made}\`, then delete the folder.`);
done();
