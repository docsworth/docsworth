import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { KnowledgeService, type ToolError } from "../src/core/service.js";
import { copyAcme, fixedIdentity, NOW, page } from "./helpers.js";

// ui_copy_links: a copy's text, its links written for the folder it lands in rather than its
// source's. It's given the text and the path, and reads no page.

let acme: ReturnType<typeof copyAcme>;
beforeEach(() => {
  acme = copyAcme();
});
afterEach(() => acme.cleanup());
const svc = () => new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ToolError);

const FROM = "knowledge/runbooks/deploy-production.md";
const BODY = [
  "See [rollback](./rollback.md#steps), [itself](deploy-production.md), [a section](#steps) and [payments][p].",
  "",
  "![A chart](images/chart.png) and <https://example.com/a.md>, `[not a link](./x.md)`.",
  "",
  "[p]: ../services/payments/index.md 'Payments'",
  "",
].join("\n");

describe("ui_copy_links", () => {
  it("writes each relative link for the copy's folder, to what it named from the source's, and nothing else", async () => {
    const { body } = await svc().uiCopyLinks({ path: FROM, type: "guide", dir: "guides/eu", body: BODY });
    // And as `read` gives a path, from the repository's top.
    expect((await svc().uiCopyLinks({ path: FROM, type: "guide", dir: "knowledge/guides/eu", body: BODY })).body).toBe(body);
    expect(body).toBe(
      BODY.replace("./rollback.md#steps", "../../runbooks/rollback.md#steps")
        .replace("(deploy-production.md)", "(../../runbooks/deploy-production.md)")
        .replace("images/chart.png", "../../runbooks/images/chart.png")
        .replace("../services/payments/index.md", "../../services/payments/index.md"),
    );
  });

  it("goes to a folder in the root with the root's own name only where it's given in full, whatever is there", async () => {
    mkdirSync(join(acme.root, "knowledge/knowledge"));
    writeFileSync(join(acme.root, "knowledge/knowledge/x.md"), page({ id: "gd-x", title: "X", owner_team: "devex" }));
    const link = async (dir: string) => /\((.*)\)/.exec((await svc().uiCopyLinks({ path: FROM, type: "guide", dir, body: "[r](rollback.md)" })).body)![1];
    expect([await link("knowledge/eu"), await link("knowledge/knowledge/eu")]).toEqual(["../runbooks/rollback.md", "../../runbooks/rollback.md"]);
  });

  it("goes by where draft_page puts each type, with and without a directory", async () => {
    const s = svc();
    const at = async (type: "runbook" | "service" | "guide" | "policy", dir?: string) => /\((.*)\)/.exec((await s.uiCopyLinks({ path: FROM, type, ...(dir ? { dir } : {}), body: "[r](rollback.md)" })).body)![1];
    expect(await at("runbook")).toBe("rollback.md");
    // A folder of its own, whose name isn't known yet.
    expect(await at("service")).toBe("../../runbooks/rollback.md");
    expect(await at("service", "services")).toBe("../runbooks/rollback.md");
    expect(await at("guide")).toBe("../runbooks/rollback.md");
    expect(await at("policy", "runbooks/")).toBe("rollback.md");
  });

  it("gives a copy in the same folder its text back as it was, whatever it holds", async () => {
    // A link that would be refused anywhere else: nothing has to be written, so nothing is.
    const odd = "[x](<./a?b.md>) [r](./rollback.md)\r\n";
    expect(await svc().uiCopyLinks({ path: FROM, type: "runbook", dir: "runbooks", body: odd })).toEqual({ body: odd });
  });

  it("refuses a directory that leaves the knowledge root in draft_page's words, and a text over its limit", async () => {
    for (const dir of ["../x", "/etc", "a//b", "a\\b", "."]) {
      const e = await rejection(svc().uiCopyLinks({ path: FROM, type: "guide", dir, body: "x" }));
      expect(e, dir).toMatchObject({ code: "invalid", message: "`dir` must be a relative path under knowledge/ without . or .. segments" });
    }
    expect(await rejection(svc().uiCopyLinks({ path: FROM, type: "guide", body: "x".repeat(512 * 1024 + 1) }))).toMatchObject({ code: "invalid", message: "`body` is over 512 KB" });
  });

  it("reads no page: a path nobody has, and one the reader can't see, answer as any other does", async () => {
    const s = svc();
    const ask = (path: string) => s.uiCopyLinks({ path, type: "guide", dir: "guides", body: "[r](./next.md)" });
    const hidden = "knowledge/security/rotate-db-credentials.md";
    expect(await ask(hidden)).toEqual({ body: "[r](../security/next.md)" });
    expect(await ask("knowledge/security/no-such-page.md")).toEqual(await ask(hidden));
    expect([...(s as unknown as { tainted: Set<string> }).tainted]).toEqual([]);
  });

  it("asks the policy", async () => {
    const s = svc();
    const calls: string[] = [];
    const permit = (s as unknown as { permit: (tool: string, who: unknown) => void }).permit.bind(s);
    (s as unknown as { permit: (tool: string, who: unknown) => void }).permit = (tool, who) => (calls.push(tool), permit(tool, who));
    await s.uiCopyLinks({ path: FROM, type: "guide", body: "x" });
    expect(calls).toEqual(["ui_copy_links"]);
  });
});
