import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { checkWritePath, type DiskTree, FolderLander, type FolderRefusal, pageVersion, type RepoTree } from "../src/core/landing.js";
import { EMPTY_CHANGE, type FileChange } from "../src/core/writes.js";
import { copyAcme } from "./helpers.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const DEPLOY = "knowledge/runbooks/deploy-production.md";

/** The acme example, as a folder in no repository: a write there snapshots into the store. */
function folder() {
  const copy = copyAcme();
  cleanups.push(copy.cleanup);
  const lander = new FolderLander(copy.root, loadConfig(copy.root), "Luke", () => {});
  return { root: copy.root, lander, read: (rel: string) => readFileSync(join(copy.root, rel), "utf8") };
}

const file = (pageId: string, path: string, transform: (t: string) => string, create = false) => ({
  verb: "propose" as const,
  pageId,
  path,
  transform,
  create,
  commitMessage: "m",
  title: "t",
  body: "b",
});

async function refusal(p: Promise<unknown>): Promise<{ code?: string; message: string }> {
  return p.then(
    () => ({ message: "it didn't refuse" }),
    (e: FolderRefusal | Error) => ({ ...("code" in e ? { code: e.code } : {}), message: e.message }),
  );
}

describe("the folder lander: one file", () => {
  it("writes the transformed file in place, keeping its mode, and says the history's commit", async () => {
    const { root, lander, read } = folder();
    chmodSync(join(root, DEPLOY), 0o640);
    const before = read(DEPLOY);
    const landed = await lander.landFile(file("rb-deploy-prod", DEPLOY, (t) => t.replace("30 minutes", "45 minutes")));
    expect(read(DEPLOY)).toBe(before.replace("30 minutes", "45 minutes"));
    expect(statSync(join(root, DEPLOY)).mode & 0o777).toBe(0o640);
    expect(landed).toMatchObject({ kind: "applied", history: expect.stringMatching(/^[0-9a-f]{40}$/) });
    // No temporary file left beside it.
    expect(readdirSync(join(root, "knowledge/runbooks")).filter((n) => n.startsWith(".docsworth-"))).toEqual([]);
  });

  it("refuses a change that changes nothing", async () => {
    const { lander } = folder();
    expect(await refusal(lander.landFile(file("rb-deploy-prod", DEPLOY, (t) => t)))).toEqual({ message: EMPTY_CHANGE });
  });

  it("refuses, writing nothing, when an editor saves the file while the change is made", async () => {
    const { root, lander, read } = folder();
    const edited = `${read(DEPLOY)}\nAn editor's line.\n`;
    const r = await refusal(
      lander.landFile(
        file("rb-deploy-prod", DEPLOY, (t) => {
          // Between the read and the rename, as an editor's save would land.
          writeFileSync(join(root, DEPLOY), edited);
          return t.replace("30 minutes", "45 minutes");
        }),
      ),
    );
    expect(r).toEqual({ code: "unavailable", message: "`rb-deploy-prod` changed on disk while this was written; try again" });
    expect(read(DEPLOY)).toBe(edited);
  });

  it("creates a new file and its directories, and refuses one that's there, as `already exists on disk`", async () => {
    const { root, lander, read } = folder();
    const path = "knowledge/services/billing/index.md";
    await lander.landFile(file("svc-billing", path, () => "---\ntitle: Billing\n---\n", true));
    expect(read(path)).toBe("---\ntitle: Billing\n---\n");
    expect(await refusal(lander.landFile(file("svc-billing", path, () => "x", true)))).toEqual({ message: `${path} already exists on disk` });
    expect(await refusal(lander.landFile(file("rb-deploy-prod", DEPLOY, () => "x", true)))).toEqual({ message: `${DEPLOY} already exists on disk` });
    expect(existsSync(join(root, "knowledge/services/billing"))).toBe(true);
  });

  it("refuses a page that's gone from disk as changed", async () => {
    const { root, lander } = folder();
    rmSync(join(root, DEPLOY));
    expect(await refusal(lander.landFile(file("rb-deploy-prod", DEPLOY, (t) => `${t}x`)))).toEqual({
      code: "unavailable",
      message: "`rb-deploy-prod` changed on disk while this was written; try again",
    });
  });
});

describe("the folder lander's path check (R7)", () => {
  it("refuses a directory inside the knowledge root that is a link to one outside it, and writes nothing there", async () => {
    const { root, lander } = folder();
    const outside = mkdtempSync(join(tmpdir(), "docsworth-outside-"));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, "page.md"), "---\ntitle: Outside\n---\n");
    symlinkSync(outside, join(root, "knowledge/linked"));
    const r = await refusal(lander.landFile(file("x", "knowledge/linked/page.md", (t) => `${t}changed\n`)));
    expect(r).toEqual({ code: "unavailable", message: "`knowledge/linked/page.md` is reached through a symbolic link, so Docsworth won't write it" });
    expect(readFileSync(join(outside, "page.md"), "utf8")).toBe("---\ntitle: Outside\n---\n");
    // Nor a new file under it.
    expect((await refusal(lander.landFile(file("x", "knowledge/linked/new.md", () => "x", true)))).message).toMatch(/reached through a symbolic link/);
    expect(readdirSync(outside)).toEqual(["page.md"]);
  });

  it("refuses a file that is itself a link", async () => {
    const { root, lander } = folder();
    const target = join(root, "elsewhere.md");
    writeFileSync(target, "---\ntitle: T\n---\n");
    symlinkSync(target, join(root, "knowledge/runbooks/linked.md"));
    expect((await refusal(lander.landFile(file("x", "knowledge/runbooks/linked.md", (t) => `${t}x`)))).message).toBe(
      "`knowledge/runbooks/linked.md` is reached through a symbolic link, so Docsworth won't write it",
    );
    expect(readFileSync(target, "utf8")).toBe("---\ntitle: T\n---\n");
  });

  it("refuses a path outside the knowledge root, and a path with dot segments", () => {
    const { root } = folder();
    expect(() => checkWritePath(root, "knowledge", ".knowledge/config.yaml")).toThrow("`.knowledge/config.yaml` isn't under the knowledge root, so Docsworth won't write it");
    expect(() => checkWritePath(root, "knowledge", "knowledge/../CODEOWNERS")).toThrow("`knowledge/../CODEOWNERS` isn't a plain path, so Docsworth won't write it");
  });

  it("refuses a knowledge root that is a link", () => {
    const { root } = folder();
    const real = join(root, "real-knowledge");
    mkdirSync(real);
    rmSync(join(root, "knowledge"), { recursive: true });
    symlinkSync(real, join(root, "knowledge"));
    expect(() => checkWritePath(root, "knowledge", "knowledge/a.md")).toThrow("`knowledge/a.md` is reached through a symbolic link, so Docsworth won't write it");
  });
});

describe("the folder lander: a change of several files", () => {
  const ASSET = "knowledge/runbooks/deploy-production.assets/flow.png";
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

  /** A move of the deploy page and its attachment into a new directory, read through the tree as the service reads. */
  const move =
    (dest: string, also?: (tree: DiskTree) => Promise<void>) =>
    async (_ref: string, read: RepoTree): Promise<FileChange[]> => {
      const tree = read as DiskTree;
      const page = await tree.file(DEPLOY, "disk");
      const assets = await tree.tree("knowledge/runbooks/deploy-production.assets", { recursive: true });
      // dest's directory, as destinationFree reads it.
      const root = await tree.tree(await tree.rootTree("disk"));
      expect(root.tree.some((e) => e.path === "knowledge")).toBe(true);
      await tree.tree("knowledge/runbooks");
      // Read as attachmentsAt reads it, its blob id then; then whatever changes the disk meanwhile.
      const asset = assets.tree.find((e) => e.path === "flow.png")!;
      void asset.sha;
      await also?.(tree);
      return [
        { path: DEPLOY, delete: true },
        { path: dest, bytes: Buffer.from(page!.text) },
        { path: ASSET, delete: true },
        { path: dest.replace(/\.md$/, ".assets/flow.png"), blob: asset.sha, mode: asset.mode as "100644" },
      ];
    };

  function withAsset() {
    const f = folder();
    mkdirSync(join(f.root, "knowledge/runbooks/deploy-production.assets"));
    writeFileSync(join(f.root, ASSET), PNG);
    return f;
  }

  it("moves files as they are, makes the directories, and removes the ones the move emptied", async () => {
    const { root, lander, read } = withAsset();
    const before = read(DEPLOY);
    const dest = "knowledge/runbooks/deploy/production.md";
    await lander.landChange({ verb: "propose", pageId: "rb-deploy-prod", changes: move(dest), commitMessage: "m", title: "t", body: "b" });
    expect(read(dest)).toBe(before);
    expect(readFileSync(join(root, "knowledge/runbooks/deploy/production.assets/flow.png"))).toEqual(PNG);
    expect(existsSync(join(root, DEPLOY))).toBe(false);
    // Left behind, the old attachments directory would read as a destination already taken.
    expect(existsSync(join(root, "knowledge/runbooks/deploy-production.assets"))).toBe(false);
    expect(existsSync(join(root, "knowledge/runbooks"))).toBe(true);
  });

  it("refuses, writing nothing, when a file it read changes before it writes", async () => {
    const { root, lander, read } = withAsset();
    const before = read(DEPLOY);
    const r = await refusal(
      lander.landChange({
        verb: "propose",
        pageId: "rb-deploy-prod",
        changes: move("knowledge/runbooks/deploy/production.md", async () => writeFileSync(join(root, ASSET), Buffer.from("changed"))),
        commitMessage: "m",
        title: "t",
        body: "b",
      }),
    );
    expect(r).toEqual({ code: "unavailable", message: "`rb-deploy-prod` changed on disk while this was written; try again" });
    expect(read(DEPLOY)).toBe(before);
    expect(existsSync(join(root, "knowledge/runbooks/deploy"))).toBe(false);
  });

  it("refuses a change to a path it never read, as its own fault", async () => {
    const { lander, read } = withAsset();
    const before = read(DEPLOY);
    const r = await refusal(
      lander.landChange({ verb: "propose", pageId: "rb-deploy-prod", changes: async () => [{ path: DEPLOY, bytes: Buffer.from("x") }], commitMessage: "m", title: "t", body: "b" }),
    );
    expect(r.message).toBe(`a change wrote ${DEPLOY} without reading it`);
    expect(read(DEPLOY)).toBe(before);
  });

  it("puts back what it wrote when a write fails part-way, and leaves a file changed meanwhile alone", async () => {
    const { root, lander, read } = withAsset();
    const before = read(DEPLOY);
    const blocked = "knowledge/runbooks/blocked";
    mkdirSync(join(root, blocked));
    const rollback = "knowledge/runbooks/rollback-deploy.md";
    const rollbackBefore = read(rollback);
    const r = await refusal(
      lander.landChange({
        verb: "propose",
        pageId: "rb-deploy-prod",
        changes: async (_ref, tree) => {
          const page = await tree.file(DEPLOY, "disk");
          const other = await tree.file(rollback, "disk");
          await tree.tree(blocked);
          // The directory can't be written in: the third change fails.
          chmodSync(join(root, blocked), 0o500);
          cleanups.unshift(() => chmodSync(join(root, blocked), 0o700));
          return [
            { path: DEPLOY, bytes: Buffer.from(`${page!.text}changed\n`) },
            { path: rollback, bytes: Buffer.from(`${other!.text}changed\n`) },
            { path: `${blocked}/new.md`, bytes: Buffer.from("x") },
          ];
        },
        commitMessage: "m",
        title: "t",
        body: "b",
      }),
    );
    expect(r.message).toMatch(/EACCES/);
    expect(read(DEPLOY)).toBe(before);
    expect(read(rollback)).toBe(rollbackBefore);
  });

  it("names a file it couldn't put back because it changed meanwhile, and leaves it as it is", async () => {
    const { root } = withAsset();
    const written = "knowledge/runbooks/written.md";
    const blocked = "knowledge/runbooks/blocked";
    mkdirSync(join(root, blocked));
    // An editor saves over the file this write made, before the next write fails.
    const lander = new FolderLander(root, loadConfig(root), "Luke", () => {}, (path) => {
      if (path === written) writeFileSync(join(root, written), "the editor's");
    });
    const r = await refusal(
      lander.landChange({
        verb: "propose",
        pageId: "rb-deploy-prod",
        changes: async (_ref, tree) => {
          await tree.tree("knowledge/runbooks");
          await tree.tree(blocked);
          chmodSync(join(root, blocked), 0o500);
          cleanups.unshift(() => chmodSync(join(root, blocked), 0o700));
          return [
            { path: written, bytes: Buffer.from("ours") },
            { path: `${blocked}/new.md`, bytes: Buffer.from("x") },
          ];
        },
        commitMessage: "m",
        title: "t",
        body: "b",
      }),
    );
    expect(r.message).toMatch(/EACCES.*; and knowledge\/runbooks\/written\.md couldn't be put back as it was$/);
    expect(readFileSync(join(root, written), "utf8")).toBe("the editor's");
  });
});

describe("the folder lander: Codex's second review", () => {
  // A path read twice must read the same both times: the change is built from the first look.
  it("refuses a change when a file it read reads differently a second time, writing nothing", async () => {
    const { root, lander, read } = folder();
    const before = read(DEPLOY);
    const edited = `${before}\nAn editor's line.\n`;
    const r = await refusal(
      lander.landChange({
        verb: "propose",
        pageId: "rb-deploy-prod",
        changes: async (_ref, t) => {
          const tree = t as DiskTree;
          const page = await tree.file(DEPLOY, "disk");
          writeFileSync(join(root, DEPLOY), edited); // an editor saves between the two reads
          const listed = await tree.tree("knowledge/runbooks", { recursive: true });
          void listed.tree.find((e) => e.path === "deploy-production.md")!.sha; // hashed again, as differsFromCheckout does
          return [
            { path: DEPLOY, delete: true },
            { path: "knowledge/runbooks/deploy/production.md", bytes: Buffer.from(page!.text), from: DEPLOY },
          ];
        },
        commitMessage: "m",
        title: "t",
        body: "b",
      }),
    );
    expect(r).toEqual({ code: "unavailable", message: "`rb-deploy-prod` changed on disk while this was written; try again" });
    expect(read(DEPLOY)).toBe(edited);
    expect(existsSync(join(root, "knowledge/runbooks/deploy"))).toBe(false);
  });

  it("keeps a moved file's permissions, and a new file takes the umask", async () => {
    const { root, lander } = folder();
    const asset = "knowledge/runbooks/deploy-production.assets/flow.png";
    mkdirSync(join(root, "knowledge/runbooks/deploy-production.assets"));
    writeFileSync(join(root, asset), Buffer.from("png"));
    chmodSync(join(root, DEPLOY), 0o600);
    chmodSync(join(root, asset), 0o600);
    const dest = "knowledge/runbooks/deploy/production.md";
    await lander.landChange({
      verb: "propose",
      pageId: "rb-deploy-prod",
      changes: async (_ref, t) => {
        const tree = t as DiskTree;
        const page = await tree.file(DEPLOY, "disk");
        const assets = await tree.tree("knowledge/runbooks/deploy-production.assets", { recursive: true });
        await tree.tree("knowledge/runbooks");
        await tree.tree("knowledge/runbooks/deploy-production.assets");
        const a = assets.tree.find((e) => e.path === "flow.png")!;
        return [
          { path: DEPLOY, delete: true },
          { path: dest, bytes: Buffer.from(page!.text), from: DEPLOY },
          { path: asset, delete: true },
          { path: "knowledge/runbooks/deploy/production.assets/flow.png", blob: a.sha, mode: "100644", from: asset },
          { path: "knowledge/runbooks/new.md", bytes: Buffer.from("x") },
        ];
      },
      commitMessage: "m",
      title: "t",
      body: "b",
    });
    const mode = (rel: string) => statSync(join(root, rel)).mode & 0o777;
    expect([mode(dest), mode("knowledge/runbooks/deploy/production.assets/flow.png")]).toEqual([0o600, 0o600]);
    const umask = process.umask();
    expect(mode("knowledge/runbooks/new.md")).toBe(0o666 & ~umask);
  });

  // ui_page's version reads a page's attachments: none past the attachment limit, and one it can't
  // read is said, not thrown.
  it("versions a page without reading an attachment past the limit, or failing on one it can't read", () => {
    const { root } = folder();
    const dir = join(root, "knowledge/runbooks/deploy-production.assets");
    mkdirSync(dir);
    const big = join(dir, "huge.png");
    writeFileSync(big, "");
    truncateSync(big, 64 * 1024 * 1024); // sparse: large, nothing on disk
    chmodSync(big, 0o000); // read, it would refuse: a version that reads it throws
    writeFileSync(join(dir, "small.png"), "png");
    chmodSync(join(dir, "small.png"), 0o000);
    cleanups.unshift(() => (chmodSync(big, 0o600), chmodSync(join(dir, "small.png"), 0o600)));
    const blob = "a".repeat(40);
    const v = pageVersion(root, DEPLOY, blob);
    expect(v).toMatch(/^[0-9a-f]{40}$/);
    expect(v).not.toBe(blob);
    // Changed, it versions differently: known by its size and time, not its bytes.
    chmodSync(big, 0o600);
    truncateSync(big, 64 * 1024 * 1024 + 1);
    chmodSync(big, 0o000);
    expect(pageVersion(root, DEPLOY, blob)).not.toBe(v);
  });
});

describe("the folder lander: Codex's fifth review", () => {
  // What a change read is what it was built from: a page read and then changed, even one the
  // change doesn't write (an attachment added to it), refuses the change.
  it("refuses a change when a file it read but doesn't write changed meanwhile", async () => {
    const { root, lander, read } = folder();
    const drafted = read(DEPLOY).replace("status: canonical", "status: draft");
    writeFileSync(join(root, DEPLOY), drafted);
    const assets = "knowledge/runbooks/deploy-production.assets";
    const r = await refusal(
      lander.landChange({
        verb: "propose",
        pageId: "rb-deploy-prod",
        changes: async (_ref, t) => {
          const tree = t as DiskTree;
          await tree.file(DEPLOY, "disk");
          await tree.tree("knowledge/runbooks");
          writeFileSync(join(root, DEPLOY), drafted.replace("status: draft", "status: canonical")); // verified meanwhile
          return [{ path: `${assets}/flow.png`, bytes: Buffer.from("png") }];
        },
        commitMessage: "m",
        title: "t",
        body: "b",
      }),
    );
    expect(r).toEqual({ code: "unavailable", message: "`rb-deploy-prod` changed on disk while this was written; try again" });
    expect(existsSync(join(root, assets))).toBe(false);
  });

  // A file past the limit is never read, so a change can't delete one: it couldn't be put back.
  it("refuses, before writing, a change that deletes a file past the limit", async () => {
    const { root, lander, read } = folder();
    const dir = join(root, "knowledge/runbooks/deploy-production.assets");
    mkdirSync(dir);
    const big = join(dir, "huge.png");
    writeFileSync(big, "");
    truncateSync(big, 64 * 1024 * 1024);
    const before = read(DEPLOY);
    const r = await refusal(
      lander.landChange({
        verb: "propose",
        pageId: "rb-deploy-prod",
        changes: async (_ref, t) => {
          const tree = t as DiskTree;
          const page = await tree.file(DEPLOY, "disk");
          await tree.tree("knowledge/runbooks/deploy-production.assets");
          return [
            { path: DEPLOY, bytes: Buffer.from(`${page!.text}changed\n`) },
            { path: "knowledge/runbooks/deploy-production.assets/huge.png", delete: true },
          ];
        },
        commitMessage: "m",
        title: "t",
        body: "b",
      }),
    );
    expect(r).toEqual({ code: "invalid", message: "`knowledge/runbooks/deploy-production.assets/huge.png` is over 5 MiB, which a move in the folder doesn't carry: move the page by hand" });
    expect(read(DEPLOY)).toBe(before);
    expect(statSync(big).size).toBe(64 * 1024 * 1024);
  });
});
