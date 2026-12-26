import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_ATTACHMENT_BYTES } from "../src/core/attachments.js";
import { loadConfig } from "../src/core/config.js";
import { IdentityProvider } from "../src/core/identity.js";
import { localFilePath } from "../src/core/local-identity.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { copyAcme, NOW, page } from "./helpers.js";
import { png } from "./image-fixtures.js";

// ui_move_folder in a folder in no repository: the same preview, then the files themselves, all or
// none, with no page's status changed. On GitHub: move-folder.test.ts.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const devex = (id: string, body: string, fm: Record<string, unknown> = {}) => page({ id, title: id, owner_team: "devex", ...fm }, body);
const FILES = {
  "knowledge/hb/index.md": devex("hb", "# HB\n\n[a](a.md) [terms](../glossary.md)\n"),
  "knowledge/hb/a.md": devex("hb-a", "# A\n\n[b](more/b.md) ![x](a.assets/x.png)\n"),
  "knowledge/hb/a.assets/x.png": png(),
  "knowledge/hb/more/b.md": devex("hb-b", "# B\n\n[a](../a.md)\n"),
  "knowledge/guides/out.md": devex("g-out", "# Out\n\n[hb](../hb/) [a](../hb/a.md)\n"),
};
const HERE = { from: "hb", to: "team/handbook" };

/** The acme folder with `FILES`, and its local person, on `teams`. */
function folder(teams = ["devex"], extra: Record<string, string | Buffer> = {}) {
  const { root, cleanup } = copyAcme();
  cleanups.push(cleanup);
  const home = mkdtempSync(join(tmpdir(), "docsworth-move-home-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: join(home, "config"), HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  writeFileSync(join(home, "gitconfig"), "");
  mkdirSync(join(home, "config", "docsworth"), { recursive: true });
  writeFileSync(localFilePath(env), `name: Luke\nrepos:\n  - path: ${root}\n    teams: [${teams.join(", ")}]\n`);
  const write = (rel: string, content: string | Buffer) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  };
  for (const [rel, content] of Object.entries({ ...FILES, ...extra })) write(rel, content);
  const service = (loader?: RepoLoader) => {
    const s = new KnowledgeService(root, IdentityProvider.fromEnv(loadConfig(root), env, {}, root), () => NOW, loader);
    s.surface = "http";
    cleanups.push(() => s.close());
    return s;
  };
  return { root, service, write, text: (rel: string) => readFileSync(join(root, rel), "utf8") };
}

/** Every file and folder there, but for the history store and the file that keeps it out of git: its bytes and permissions. */
function snapshot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      const rel = relative(root, path).split(sep).join("/");
      if (rel === ".knowledge/git" || rel === ".knowledge/.gitignore") continue;
      const s = statSync(path);
      out.set(rel, e.isDirectory() ? "folder" : `${(s.mode & 0o777).toString(8)} ${createHash("sha1").update(readFileSync(path)).digest("hex")}`);
      if (e.isDirectory()) walk(path);
    }
  };
  walk(root);
  return out;
}
type Args = Partial<Parameters<KnowledgeService["uiMoveFolder"]>[0]>;
const show = async (s: KnowledgeService, args: Args = {}) => {
  const r = await s.uiMoveFolder({ ...HERE, ...args });
  if (!("preview" in r)) throw new Error("a preview was expected");
  return r;
};
const move = async (s: KnowledgeService, args: Args = {}) => s.uiMoveFolder({ ...HERE, reason: "r", ...args, seen: (await show(s, args)).seen });
const refusal = (p: Promise<unknown>) => p.then((v) => v, (e: { code?: string; message: string }) => ({ code: e.code, message: e.message }));
const status = (text: string) => /^status: (\w+)$/m.exec(text)![1];

describe("moving a folder in the folder itself (R11)", () => {
  it("the preview says what would move, lists no pull requests, and writes nothing", async () => {
    const f = folder();
    const before = snapshot(f.root);
    expect(await show(f.service())).toMatchObject({ preview: true, ready: true, attachments: 1, files: 9, problems: [], owners: null, prs: null, linking: [{ id: "g-out" }] });
    expect(snapshot(f.root)).toEqual(before);
  });

  it("moves every page with its attachments and permissions, keeps each status, and leaves no empty folder", async () => {
    const f = folder();
    chmodSync(join(f.root, "knowledge/hb/a.md"), 0o755);
    const r = await move(f.service());
    expect(r).toEqual({ applied: true, history: expect.stringMatching(/^[0-9a-f]{40}$/), to: "team/handbook", moved: { pages: 3, attachments: 1, linking: 1 } });
    expect(existsSync(join(f.root, "knowledge/hb"))).toBe(false);
    expect(f.text("knowledge/team/handbook/index.md")).toContain("[a](a.md) [terms](../../glossary.md)");
    expect(f.text("knowledge/team/handbook/a.md")).toBe(FILES["knowledge/hb/a.md"]);
    expect(statSync(join(f.root, "knowledge/team/handbook/a.md")).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(f.root, "knowledge/team/handbook/a.assets/x.png")).equals(png())).toBe(true);
    expect(f.text("knowledge/guides/out.md")).toContain("[hb](../team/handbook/) [a](../team/handbook/a.md)");
    for (const p of ["team/handbook/index.md", "team/handbook/a.md", "team/handbook/more/b.md", "guides/out.md"]) expect(status(f.text(`knowledge/${p}`)), p).toBe("canonical");
    expect(existsSync(join(f.root, ".knowledge/verified"))).toBe(false);
    // The pages are there at once, under their own ids.
    expect(await f.service().uiFolder({ path: "team/handbook" })).toMatchObject({ index: { id: "hb" } });
  });

  it("a page with a change waiting stays a draft, and agents keep its verified version, its links following", async () => {
    // `hb-a`: the page's route on a docs site, which moves with it.
    const f = folder(["devex"], { "knowledge/hb/r.md": devex("hb-r", "[a](hb-a) [terms](../glossary.md)\n") });
    for (const id of ["hb-b", "g-out", "hb-r"]) await f.service().proposeEdit({ id, append: "New.", reason: "r" });
    await move(f.service());
    expect(f.text(".knowledge/verified/hb-r.md")).toContain("[a](hb-a) [terms](../../glossary.md)");
    expect(status(f.text("knowledge/team/handbook/more/b.md"))).toBe("draft");
    expect(f.text(".knowledge/verified/hb-b.md")).toBe(FILES["knowledge/hb/more/b.md"]);
    expect(f.text(".knowledge/verified/g-out.md")).toContain("[hb](../team/handbook/) [a](../team/handbook/a.md)");
    const read = await f.service().read({ id: "g-out" });
    expect(read).toMatchObject({ status: "canonical", citable: true, pending: true });
    expect(read.content).toContain("[a](../team/handbook/a.md)");
    expect(read.content).not.toContain("New.");
  });

  it("a page whose verified version alone links in is one it changes: shown, held to what was shown, and kept from a tab that read a team's page", async () => {
    const f = folder(["devex", "security"], {
      "knowledge/sec/plan.md": page({ id: "sec-plan", title: "sec-plan", acl: "security", owner_team: "devex" }, "# Plan\n"),
      "knowledge/guides/two.md": devex("g-two", "# Two\n\n[plan](../sec/plan.md)\n"),
    });
    const args = { from: "sec", to: "team/sec" };
    await f.service().proposeEdit({ id: "g-two", body: "# Two\n", reason: "r" }); // the draft drops the link
    const s = f.service();
    const shown = await show(s, args);
    expect(shown).toMatchObject({ ready: true, reload: false, linking: [{ id: "g-two" }], files: 3 });
    const copy = ".knowledge/verified/g-two.md";
    const before = f.text(copy);
    // A tab that has read that plan can't change what everyone's agents are given.
    const tainted = f.service();
    await tainted.read({ id: "sec-plan" });
    expect(await show(tainted, args)).toMatchObject({ reload: true });
    expect(await refusal(tainted.uiMoveFolder({ ...args, reason: "r", seen: shown.seen }))).toMatchObject({ code: "forbidden", message: expect.stringContaining("this tab read pages restricted to @acme/security") });
    expect(f.text(copy)).toBe(before);
    // That version is another one now: shown again.
    f.write(copy, before.replace("# Two", "# Two, as verified"));
    expect(await f.service().uiMoveFolder({ ...args, reason: "r", seen: shown.seen })).toMatchObject({ preview: true, changed: true, ready: true, linking: [{ id: "g-two" }] });
    expect(existsSync(join(f.root, "knowledge/sec/plan.md"))).toBe(true);
    expect(await move(f.service(), args)).toMatchObject({ applied: true, moved: { pages: 1, linking: 1 } });
    expect(f.text(copy)).toContain("# Two, as verified\n\n[plan](../team/sec/plan.md)");
  });

  it("says which link in a verified version it can't keep, with the rest", async () => {
    const f = folder(["devex"], { "knowledge/hb/a#b.md": devex("hb-hash", "x"), "knowledge/guides/odd.md": devex("g-odd", "[x](../hb/a%23b.md)\n") });
    await f.service().proposeEdit({ id: "g-odd", body: "Nothing.\n", reason: "r" });
    const r = await show(f.service());
    expect(r.ready).toBe(false);
    expect(r.problems.sort()).toEqual([
      "`hb/a#b.md` can't be written at `team/handbook/a#b.md`: a page's path there is at most 200 letters, digits, `.`, `-`, `_` and `/`. Move that page on its own first",
      "a link in `g-odd`'s verified version (`../hb/a%23b.md`) can't be rewritten to follow the move: change it first",
    ]);
  });

  it("waits for a load that says which verified versions there are", async () => {
    const f = folder();
    const loader = new RepoLoader(f.root, { now: () => NOW });
    cleanups.push(() => loader.close());
    const s = f.service(loader);
    await s.proposeEdit({ id: "hb-b", append: "New.", reason: "r" }); // so that there's a verified version
    // Every load sees a page change while it reads, until the bound keeps the closed one.
    let n = 0;
    loader.afterPages = () => f.write("knowledge/glossary.md", `${f.text("knowledge/glossary.md")}\nEdit ${++n}.\n`);
    for (let i = 0; i < 4; i++) loader.current();
    loader.afterPages = null;
    expect(loader.current().repo.copiesUnsettled).toBe(true);
    expect(await refusal(s.uiMoveFolder(HERE))).toEqual({ code: "unavailable", message: "`hb` changed on disk while this was written; try again" });
  });

  it("an attachment past the limit is a problem, and is never read", async () => {
    const f = folder(["devex"], { "knowledge/hb/a.assets/big.png": Buffer.alloc(MAX_ATTACHMENT_BYTES + 1) });
    expect((await show(f.service())).problems).toEqual([`\`hb-a\`'s attachment \`big.png\` is over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB, which a move in the folder doesn't carry: move it by hand`]);
  });

  it("a page the person can't see stays where it is, unsaid; a folder of those alone isn't there", async () => {
    const secret = page({ id: "hb-secret", acl: "security", owner_team: "security" }, "[a](a.md)\n");
    const f = folder(["devex"], { "knowledge/hb/secret.md": secret, "knowledge/vault/one.md": page({ id: "v", acl: "security", owner_team: "security" }) });
    const without = await show(folder().service());
    expect(await show(f.service())).toEqual(without);
    await move(f.service());
    expect(f.text("knowledge/hb/secret.md")).toBe(secret);
    for (const from of ["vault", "nope"]) expect(await refusal(f.service().uiMoveFolder({ from, to: "x" }))).toEqual({ code: "not_found", message: `no directory \`${from}\`` });
  });

  it("a name that differs only by capitals: refused where the disk takes them for one", async () => {
    const f = folder(["devex"], { "knowledge/vault/k.md": page({ id: "vault-k", acl: "security", owner_team: "devex" }) });
    const one = existsSync(join(f.root, "KNOWLEDGE"));
    const before = snapshot(f.root);
    for (const [from, to, problem] of [
      ["hb", "HB", "this disk takes `HB` and `hb` for one name, and `hb` is there: move to another name first, then to this one"],
      ["hb/more", "GUIDES", "this disk takes `GUIDES` and `guides` for one name, and `guides` is there: move to another name first, then to this one"],
      ["hb", "Guides/hb", "this disk takes `Guides` and `guides` for one name, and `guides` is there: move to another name first, then to this one"],
      // A folder the person can't see a page in: nothing of how it's spelled, or that it's a folder.
      ["hb", "Vault/hb", "this disk takes capitals and small letters for one name, so `Vault` can't be made on it: choose another name"],
    ] as const) {
      const r = await show(f.service(), { from, to });
      expect(r.problems, to).toEqual(one ? [problem] : []);
      if (one) expect(await f.service().uiMoveFolder({ from, to, reason: "r", seen: r.seen })).toMatchObject({ preview: true, ready: false });
    }
    if (one) {
      expect(snapshot(f.root)).toEqual(before);
      // Nor of one that's a team's, to someone on it: the answer taints nothing.
      const m = folder(["devex", "security"], { "knowledge/vault/k.md": page({ id: "vault-k", acl: "security", owner_team: "devex" }) });
      expect((await show(m.service(), { to: "Vault/hb" })).problems).toEqual(["this disk takes capitals and small letters for one name, so `Vault` can't be made on it: choose another name"]);
    } else expect(await move(f.service(), { to: "HB" })).toMatchObject({ applied: true });
  });

  it("puts every byte back where a step fails, whichever it is", async () => {
    const f = folder();
    await f.service().proposeEdit({ id: "g-out", append: "New.", reason: "r" });
    const before = snapshot(f.root);
    const points: string[] = [];
    // Once through, on a copy of the same folder, for the points a failure can come at.
    const g = folder();
    await g.service().proposeEdit({ id: "g-out", append: "New.", reason: "r" });
    const counting = g.service();
    counting.folderWritten = (path) => void points.push(path);
    await move(counting);
    expect(points.length).toBeGreaterThan(5);
    for (const [i, point] of points.entries()) {
      const s = f.service();
      const { seen } = await show(s);
      let n = 0;
      s.folderWritten = () => {
        if (n++ === i) throw new Error("the disk is full");
      };
      expect(await refusal(s.uiMoveFolder({ ...HERE, reason: "r", seen })), point).toMatchObject({ message: expect.stringContaining("the disk is full") });
      expect(snapshot(f.root), `${i}: ${point}`).toEqual(before);
    }
  }, 60_000);

  it("and where an old file can't be removed, once the new ones are written", async () => {
    const f = folder();
    const s = f.service();
    const { seen } = await show(s);
    const before = snapshot(f.root);
    const locked = join(f.root, "knowledge/hb/more");
    chmodSync(locked, 0o555);
    try {
      expect(await refusal(s.uiMoveFolder({ ...HERE, reason: "r", seen }))).toMatchObject({ message: expect.stringMatching(/EACCES|EPERM/) });
    } finally {
      chmodSync(locked, 0o755);
    }
    expect(snapshot(f.root)).toEqual(before);
  });

  it("writes nothing where the folder isn't as it was shown, or changes while it's written", async () => {
    const f = folder();
    const { seen } = await show(f.service());
    f.write("knowledge/hb/a.md", devex("hb-a", "# A\n\nEdited.\n"));
    const s = f.service();
    const again = await s.uiMoveFolder({ ...HERE, reason: "r", seen });
    expect(again).toMatchObject({ preview: true, changed: true, ready: true });
    // And an editor's save after the plan is made, before anything is written.
    const before = snapshot(f.root);
    before.delete("knowledge/glossary.md");
    s.beforeBuild = () => f.write("knowledge/glossary.md", `${f.text("knowledge/glossary.md")}[a](hb/a.md)\n`);
    const late = (await refusal(s.uiMoveFolder({ ...HERE, reason: "r", seen: (again as { seen: string }).seen }))) as { code?: string; preview?: true };
    expect(late.code === "unavailable" || late.preview).toBe(true);
    const after = snapshot(f.root);
    after.delete("knowledge/glossary.md");
    expect(after).toEqual(before);
  });

  it.each([
    ["at the first folder of the new path", "knowledge/team", "team"],
    ["further down", "knowledge/team/handbook/more", "team/handbook/more"],
  ])("a file where a folder would go, %s, said once, as every other problem", async (_, at, said) => {
    const f = folder(["devex"], { [at]: "a file" });
    expect((await show(f.service())).problems).toEqual([`\`${said}\` on disk is a file, so nothing can go under it`]);
  });

  it("refuses to rewrite a verified version that isn't UTF-8 text, and leaves its bytes", async () => {
    const f = folder(); // `hb` links out, so its text must change
    await f.service().proposeEdit({ id: "hb", append: "New.", reason: "r" });
    const copy = ".knowledge/verified/hb.md";
    f.write(copy, Buffer.concat([Buffer.from(f.text(copy)), Buffer.from("Caf\xe9\n", "latin1")]));
    const before = snapshot(f.root);
    const { problems, seen } = await show(f.service());
    expect(problems).toEqual(["`hb`'s verified version isn't UTF-8 text, so its links can't be rewritten: verify the page first"]);
    expect(await f.service().uiMoveFolder({ ...HERE, reason: "r", seen })).toMatchObject({ preview: true, ready: false });
    // Nor does moving that page alone.
    expect(await refusal(f.service().proposeEdit({ id: "hb", move_to: "elsewhere/hb.md", reason: "r" }))).toEqual({ code: "invalid", message: "`hb`'s verified version isn't UTF-8 text, so its links can't be rewritten: verify the page first" });
    expect(snapshot(f.root)).toEqual(before);
  });

  it("names the folder, not its new name, where a page that moves is saved between the plan and the write", async () => {
    const f = folder();
    const s = f.service();
    const { seen } = await show(s);
    // The copies are the plan's last read, so this lands after it and before the lander looks again.
    const inner = s as unknown as { copiesForMove: (...args: unknown[]) => unknown };
    const copies = inner.copiesForMove.bind(s);
    let saved = 0;
    inner.copiesForMove = (...args) => {
      const r = copies(...args);
      if (!saved++) f.write("knowledge/hb/a.md", devex("hb-a", "# A\n\nEdited.\n"));
      return r;
    };
    expect(await refusal(s.uiMoveFolder({ ...HERE, reason: "r", seen }))).toEqual({ code: "unavailable", message: "`hb` changed on disk while this was written; try again" });
    expect(saved).toBe(1);
    expect(f.text("knowledge/hb/a.md")).toContain("Edited.");
  });
});
