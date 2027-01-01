import { describe, expect, it } from "vitest";
import { checkedAgainst } from "../src/core/checked-against.js";
import { GitHubClient } from "../src/core/github.js";
import { KnowledgeService, resetSourceCaches } from "../src/core/service.js";
import type { RecordPin } from "../src/core/verifications.js";
import { A, B, cleanups, doc, kb } from "./changed-fixture.js";
import { FakeSourceRepos } from "./fake-source-repos.js";
import { NOW } from "./helpers.js";

// Whether a page was checked against a file it names, on real git repositories: each way the file, or
// its commit, gets on a page. True and false only where it's known; null where it can't be told.

const [P1, P2, P3] = ["1", "2", "3"].map((d) => d.repeat(40)) as [string, string, string];
const file = (commit: string, path = "deploy.sh", repo = "acme/infra") => ({ repo, path, commit });
/** Page a on its own date, naming `sources`. */
const a = (sources: unknown[] | null, fm: Record<string, unknown> = {}, body = "one\n") => doc("a", body, { ...(sources ? { sources } : {}), ...fm });
const pin = (from: string, to: string, path = "deploy.sh"): RecordPin => ({ repo: "acme/infra", path, from, to });

function answers(k: ReturnType<typeof kb>, id = "a") {
  const { repo, named } = k.result();
  const page = repo.byId.get(id)!;
  return page.sources!.map((s) => checkedAgainst(page, s, { named }));
}

describe("a page verified by its own date", () => {
  it("no: the file was named after the verification", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: a(null) });
    k.put("2026-10-05", { [A]: a([file(P1)]) });
    expect(answers(k)).toEqual([false]);
    // Nor does a change to something else, or to the text, make it so.
    k.put("2026-10-06", { [A]: a([file(P1)], { title: "A" }, "two\n") });
    expect(answers(k)).toEqual([false]);
  });

  it("yes: the verification brought the commit, by naming the file or by moving it", () => {
    const k = kb();
    k.put("2026-09-01", { [A]: a([file(P1)], { last_verified: "2026-09-01" }), [B]: doc("b", "b\n") });
    k.put("2026-10-01", { [A]: a([file(P2), file(P2, "new.sh")]) });
    expect(answers(k)).toEqual([true, true]);
    k.put("2026-10-05", { [A]: a([file(P2), file(P2, "new.sh"), file(P3, "later.sh")]) });
    expect(answers(k)).toEqual([true, true, false]);
  });

  it("yes for a page that was new, verified as it was written; no for one put on it later at another commit", () => {
    const k = kb();
    k.put("2026-09-20", { [B]: doc("b", "b\n") });
    k.put("2026-10-01", { [A]: a([file(P1)]) });
    expect(answers(k)).toEqual([true]);
    k.put("2026-10-05", { [A]: a([file(P2)]) });
    expect(answers(k)).toEqual([false]);
  });

  it("can't be told where the verification left the commit: it may not have read the file", () => {
    const k = kb();
    k.put("2026-09-01", { [A]: a([file(P1), file(P1, "b.sh")], { last_verified: "2026-09-01" }) });
    k.put("2026-10-01", { [A]: a([file(P1), file(P2, "b.sh")]) });
    expect(answers(k)).toEqual([null, true]);
  });

  it("can't be told of a draft verified the day it was written with its file's commit as it was, and is once the commit moves", () => {
    const k = kb();
    k.put("2026-09-20", { [B]: doc("b", "b\n") });
    k.put("2026-10-01", { [A]: a([file(P1), file(P1, "b.sh")], { status: "draft" }) });
    expect(answers(k)).toEqual([false, false]); // a draft was never verified
    k.put("2026-10-01", { [A]: a([file(P1), file(P2, "b.sh")]) });
    expect(answers(k)).toEqual([null, true]);
  });

  it("reads the page where it was before a move, and a verify's merge as one change", () => {
    const k = kb();
    k.put("2026-09-01", { [A]: a([file(P1)], { last_verified: "2026-09-01" }) });
    k.git(["branch", "verify"]);
    k.git(["symbolic-ref", "HEAD", "refs/heads/verify"]);
    k.put("2026-10-01", { [A]: a([file(P2)]) });
    k.git(["symbolic-ref", "HEAD", "refs/heads/main"]);
    k.put("2026-10-02", { [A]: a([file(P2)]) }, "refs/heads/verify");
    expect(answers(k)).toEqual([true]);
    k.remove(A);
    k.put("2026-10-05", { "knowledge/sub/a.md": a([file(P2)]) });
    expect(answers(k)).toEqual([true]);
  });

  it("can't be told past a version nobody can read, or with no history", () => {
    const k = kb();
    k.put("2026-09-01", { [A]: a([file(P1)], { last_verified: "2026-09-01" }), [B]: doc("b", "b\n") });
    k.put("2026-09-10", { [A]: "---\nid: a\ntitle: [broken\n---\n" });
    k.put("2026-10-01", { [A]: a([file(P1)]) });
    expect(answers(k)).toEqual([null]);
    // The same where the version before had a malformed list, and where a team's page was opened to everyone.
    k.put("2026-10-03", { [B]: doc("b", "b\n", { last_verified: "2026-10-02", sources: [{ repo: "acme/infra" }] }) });
    k.put("2026-10-04", { [B]: doc("b", "b\n", { last_verified: "2026-10-04", sources: [file(P1)] }) });
    expect(answers(k, "b")).toEqual([null]);
    k.put("2026-10-05", { [B]: doc("b", "b\n", { last_verified: "2026-10-05", sources: [file(P2)], acl: "platform" }) });
    k.put("2026-10-06", { [B]: doc("b", "b\n", { last_verified: "2026-10-05", sources: [file(P2)] }) });
    expect(answers(k, "b")).toEqual([null]);
  });

  it("counts a verification in the checkout that no commit has yet", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: a([file(P1), file(P1, "b.sh")]) });
    k.write({ [A]: a([file(P2), file(P1, "b.sh")], { last_verified: "2026-10-20" }) });
    expect(answers(k)).toEqual([true, null]);
  });
});

describe("a page verified by a record", () => {
  it("yes for the files the record holds, moved or found at the same commit", () => {
    const k = kb();
    const at = k.put("2026-10-01", { [A]: a([file(P1), file(P1, "b.sh")]) });
    k.record("a", A, at, { sources: [pin(P1, P2), pin(P1, P1, "b.sh")] });
    expect(answers(k)).toEqual([true, true]);
  });

  it("no for one named since; can't be told for one it named and didn't read", () => {
    const k = kb();
    const at = k.put("2026-10-01", { [A]: a([file(P1), file(P1, "private.sh")]) });
    k.record("a", A, at, { sources: [pin(P1, P2)] });
    k.put("2026-10-25", { [A]: a([file(P1), file(P1, "private.sh"), file(P3, "new.sh")]) });
    expect(answers(k)).toEqual([true, null, false]);
  });

  it("no once its commit is changed by hand, and with a record that holds none", () => {
    const k = kb();
    const at = k.put("2026-10-01", { [A]: a(null) });
    k.record("a", A, at);
    k.put("2026-10-25", { [A]: a([file(P1)]) });
    expect(answers(k)).toEqual([false]);
    const at2 = k.put("2026-10-26", { [A]: a([file(P1)], {}, "two\n") });
    k.record("a", A, at2, { verified: "2026-10-27", sources: [pin(P1, P2)] });
    expect(answers(k)).toEqual([true]);
    k.put("2026-10-28", { [A]: a([file(P3)], {}, "two\n") });
    expect(answers(k)).toEqual([null]); // named then, at a commit nobody is known to have read
  });

  it("can't be told where the record's commit isn't here to read", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: a([file(P1)]) });
    k.record("a", A, "f".repeat(40), { sources: [pin(P2, P3)] });
    expect(answers(k)).toEqual([null]);
  });
});

it("the page's view says it of each file, with the day of the version it names, on a real checkout", async () => {
  resetSourceCaches();
  const fake = new FakeSourceRepos();
  fake.add("acme/knowledge", { id: 1 });
  fake.add("acme/infra", { id: 2 });
  const files = { "a.sh": "1", "b.sh": "1", "c.sh": "1" };
  const old = fake.commit("acme/infra", files, undefined, { at: "2026-08-30T23:30:00Z" });
  const then = fake.commit("acme/infra", { ...files, "a.sh": "2" }, undefined, { at: "2026-09-30T08:00:00Z" });
  fake.commit("acme/infra", { ...files, "a.sh": "3" }, undefined, { at: "2026-10-20T08:00:00Z" });
  const k = kb();
  k.put("2026-09-01", { [A]: a([file(old, "c.sh")], { last_verified: "2026-09-01" }) });
  k.put("2026-10-01", { [A]: a([file(then, "a.sh"), file(old, "c.sh")]) });
  k.put("2026-10-05", { [A]: a([file(then, "a.sh"), file(old, "c.sh"), file(then, "b.sh")]) });
  const identity = { mode: "github" as const, login: "ana", teams: new Set<string>(), repoAccess: true, canWrite: true };
  const s = new KnowledgeService(k.root, { get: async () => identity, fresh: async () => identity, github: new GitHubClient("ana", { fetch: fake.fetch }) }, () => NOW);
  cleanups.push(() => s.close());
  expect((await s.uiSources({ id: "a" })).sources).toMatchObject([
    { path: "a.sh", state: "changed", checked: true, day: "2026-09-30" },
    { path: "c.sh", state: "unchanged", checked: null, day: "2026-08-30" },
    { path: "b.sh", state: "unchanged", checked: false, day: "2026-09-30" },
  ]);
});
