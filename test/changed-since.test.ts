import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { changedSinceVerified, LIMITS } from "../src/core/changed-since.js";
import { rewriteLinks } from "../src/core/move.js";
import { loadRepo } from "../src/core/repo.js";
import { untoldLines } from "../src/core/stale.js";
import { A, B, cleanups, CONFIG, doc, kb, OWNERS } from "./changed-fixture.js";
import { NOW } from "./helpers.js";

// A page whose text changed after it was last verified (docs/format-spec.md, "Changed since it was
// verified"), on real git repositories: which pages say so, and the many changes that aren't one.

describe("a page verified by its own date", () => {
  it("says so once its text changed after the commit that gave it that date", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("b", "one\n") });
    expect(k.changed()).toEqual([]);
    k.put("2026-10-10", { [A]: doc("a", "two\n") });
    expect(k.changed()).toEqual(["a"]);
    k.put("2026-10-12", { [A]: doc("a", "three\n") });
    expect(k.changed()).toEqual(["a"]);
    expect(k.untold()).toEqual([]);
  });

  it("is cleared by a new date, with or without a change beside it", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("b", "one\n") });
    k.put("2026-10-10", { [A]: doc("a", "two\n"), [B]: doc("b", "two\n") });
    expect(k.changed()).toEqual(["a", "b"]);
    k.put("2026-10-15", { [A]: doc("a", "two\n", { last_verified: "2026-10-15" }), [B]: doc("b", "three\n", { last_verified: "2026-10-15" }) });
    expect(k.changed()).toEqual([]);
  });

  it("isn't changed by its frontmatter alone, nor by text put back as it was", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("b", "one\n") });
    k.put("2026-10-10", { [A]: doc("a", "one\n", { title: "Renamed", review_every: "60d", description: "New" }), [B]: doc("b", "two\n") });
    k.put("2026-10-11", { [B]: doc("b", "one\n") });
    expect(k.changed()).toEqual([]);
  });

  it("counts from the verification, not from the draft that had the same date", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "a draft\n", { status: "draft" }) });
    k.put("2026-10-01", { [A]: doc("a", "corrected, then verified\n") });
    expect(k.changed()).toEqual([]);
    k.put("2026-10-10", { [A]: doc("a", "changed\n") });
    expect(k.changed()).toEqual(["a"]);
  });

  it("isn't cleared by a spell as a draft, made canonical again with the date it had", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n") });
    k.put("2026-10-10", { [A]: doc("a", "rewritten\n", { status: "draft" }) });
    k.put("2026-10-12", { [A]: doc("a", "rewritten\n") });
    expect(k.changed()).toEqual(["a"]);
  });

  it.each([
    ["with its id still there", (text: string) => text.replace("status: canonical", "status: canonicl")],
    ["with nothing readable", (text: string) => text.replace("---\n", "<<<<<<< HEAD\n---\n")],
  ])("isn't cleared by a spell with its frontmatter broken, %s, and put right", (_, broken) => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("b", "one\n") });
    k.put("2026-10-05", { [A]: doc("a", "two\n") });
    k.put("2026-10-07", { [A]: broken(doc("a", "two\n")), [B]: broken(doc("b", "one\n")) });
    k.put("2026-10-08", { [A]: doc("a", "two\n"), [B]: doc("b", "one\n") });
    expect([k.changed(), k.untold()]).toEqual([["a"], []]);
  });

  it("counts from the adoption that dated it, whatever it said before", () => {
    const k = kb();
    k.put("2026-06-01", { [A]: "# A\n\nNo frontmatter yet.\n" });
    k.put("2026-10-05", { [A]: doc("a", "# A\n\nNo frontmatter yet, tidied.\n") });
    expect([k.changed(), k.untold()]).toEqual([[], []]);
  });

  it("a change written before the date and merged after it counts, by when it reached the default branch", () => {
    const k = kb();
    k.put("2026-09-20", { [A]: doc("a", "one\n\nmiddle\n\nend\n", { last_verified: "2026-09-20" }), [B]: doc("b", "one\n") });
    k.git(["branch", "edit"]);
    k.git(["symbolic-ref", "HEAD", "refs/heads/edit"]);
    k.put("2026-09-25", { [A]: doc("a", "one\n\nmiddle\n\nnew end\n", { last_verified: "2026-09-20" }) });
    k.git(["symbolic-ref", "HEAD", "refs/heads/main"]);
    k.put("2026-10-01", { [A]: doc("a", "one\n\nmiddle\n\nend\n") });
    expect(k.changed()).toEqual([]);
    k.put("2026-10-08", { [A]: doc("a", "one\n\nmiddle\n\nnew end\n") }, "refs/heads/edit");
    expect(k.changed()).toEqual(["a"]);
  });

  it("what one merge brings is one change: a branch that dated the page, then went on editing it", () => {
    const k = kb();
    k.put("2026-09-20", { [A]: doc("a", "one\n", { last_verified: "2026-09-20" }) });
    k.git(["config", "log.diffMerges", "off"]);
    k.git(["branch", "edit"]);
    k.git(["symbolic-ref", "HEAD", "refs/heads/edit"]);
    k.put("2026-10-01", { [A]: doc("a", "two\n") });
    k.put("2026-10-02", { [A]: doc("a", "two, as the review asked\n") });
    k.git(["symbolic-ref", "HEAD", "refs/heads/main"]);
    k.put("2026-10-03", { [A]: doc("a", "two, as the review asked\n") }, "refs/heads/edit");
    expect(k.changed()).toEqual([]);
    k.put("2026-10-10", { [A]: doc("a", "three\n") });
    expect(k.changed()).toEqual(["a"]);
  });

  it("a branch cut before the verification and merged after a change doesn't hide the change", () => {
    const k = kb();
    k.put("2026-09-20", { [A]: doc("a", "one\n", { last_verified: "2026-09-20" }) });
    k.git(["branch", "retitle"]);
    k.put("2026-10-01", { [A]: doc("a", "one\n") });
    k.put("2026-10-05", { [A]: doc("a", "two\n") });
    k.git(["symbolic-ref", "HEAD", "refs/heads/retitle"]);
    k.put("2026-10-06", { [A]: doc("a", "one\n", { last_verified: "2026-09-20", title: "New" }) });
    k.git(["symbolic-ref", "HEAD", "refs/heads/main"]);
    k.put("2026-10-08", { [A]: doc("a", "two\n", { title: "New" }) }, "refs/heads/retitle");
    expect(k.changed()).toEqual(["a"]);
  });

  it("an uncommitted edit counts, and an uncommitted new date clears it", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n") });
    k.write({ [A]: doc("a", "edited in the checkout\n") });
    expect(k.changed()).toEqual(["a"]);
    k.write({ [A]: doc("a", "edited in the checkout\n", { last_verified: "2026-10-20" }) });
    expect(k.changed()).toEqual([]);
  });

  it("a page no commit holds yet can't be told: it may have been moved there, and changed", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n") });
    k.write({ [B]: doc("b", "new\n") });
    expect(k.changed()).toEqual([]);
    expect(k.untold()).toEqual(["b"]);
    // Nor can one that took a committed page's place, not committed yet.
    for (const date of ["2026-10-01", "2026-10-20"]) {
      k.write({ [A]: doc("other", "another page\n", { last_verified: date }) });
      expect(k.changed()).toEqual([]);
      expect(k.untold()).toEqual(["b", "other"]);
    }
  });

  it("a date typed ahead of its commit still says so once the text changes in the days since", () => {
    const k = kb();
    k.put("2026-09-01", { [A]: doc("a", "one\n") });
    k.put("2026-10-10", { [A]: doc("a", "two\n") });
    expect(k.changed()).toEqual(["a"]);
  });

  it("a checkout git gave Windows line endings reads as the file it came from", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n\ntwo\n"), [B]: doc("b", "one\n") });
    k.put("2026-10-10", { [B]: doc("b", "two\n") });
    k.write({ [A]: doc("a", "one\n\ntwo\n").replace(/\n/g, "\r\n"), [B]: doc("b", "two\n").replace(/\n/g, "\r\n") });
    expect(k.changed()).toEqual(["b"]);
  });
});

describe("a page verified by a record", () => {
  it("says so once its text isn't what it was at the record's commit, and verifying it again clears it", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n") });
    // Changed after its own date, then verified as changed: the record's commit is what counts.
    const verified = k.put("2026-10-10", { [A]: doc("a", "two\n") });
    expect(k.changed()).toEqual(["a"]);
    k.record("a", A, verified);
    expect(k.changed()).toEqual([]);
    const after = k.put("2026-10-25", { [A]: doc("a", "three\n") });
    expect(k.changed()).toEqual(["a"]);
    k.record("a", A, after, { verified: "2026-10-26" });
    expect(k.changed()).toEqual([]);
    expect(k.untold()).toEqual([]);
  });

  it("a record older than the page's own date isn't what it's held to", () => {
    const k = kb();
    const first = k.put("2026-10-01", { [A]: doc("a", "one\n") });
    k.record("a", A, first, { verified: "2026-10-02" });
    k.put("2026-10-10", { [A]: doc("a", "two\n", { last_verified: "2026-10-10" }) });
    expect(k.changed()).toEqual([]);
    k.put("2026-10-12", { [A]: doc("a", "three\n", { last_verified: "2026-10-10" }) });
    expect(k.changed()).toEqual(["a"]);
  });

  it("can't be told where the clone lacks the commit", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("b", "one\n") });
    k.record("a", A, "a".repeat(40));
    expect([k.changed(), k.untold()]).toEqual([[], ["a"]]);
  });

  it("a checkout behind the commit holds older text, not changed text", () => {
    const k = kb();
    const old = k.put("2026-10-01", { [A]: doc("a", "one\n") });
    const ahead = k.put("2026-10-10", { [A]: doc("a", "two\n") });
    k.record("a", A, ahead);
    k.git(["reset", "-q", "--hard", old]);
    expect([k.changed(), k.untold()]).toEqual([[], ["a"]]);
  });

  it("one record naming a tree doesn't stop the others being told: it's held to the text there", () => {
    const k = kb();
    const first = k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("b", "one\n") });
    const tree = k.git(["rev-parse", `${first}^{tree}`]).trim();
    k.record("a", A, tree);
    k.record("b", B, first);
    k.put("2026-10-25", { [A]: doc("a", "two\n"), [B]: doc("b", "two\n") });
    expect(k.untold()).toEqual([]);
    expect(k.changed()).toEqual(["a", "b"]);
  });

  it("isn't held to another page's text, where the record's path was that page's", () => {
    const k = kb();
    const first = k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("b", "other\n") });
    k.record("a", B, first);
    expect([k.changed(), k.untold()]).toEqual([[], ["a"]]);
  });
});

describe("a page that moved", () => {
  const MOVED = "knowledge/ops/deep/a.md";

  it.each(["its own date", "a record"])("is followed to where it was verified: %s", (by) => {
    const k = kb();
    const first = k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("b", "b\n") });
    if (by === "a record") k.record("a", A, first);
    k.remove(A);
    k.put("2026-10-22", { [MOVED]: doc("a", "one\n") });
    expect(k.changed()).toEqual([]);
    // Another page takes the path it left.
    k.put("2026-10-23", { [A]: doc("c", "c\n", { last_verified: "2026-10-23" }) });
    expect(k.changed()).toEqual([]);
    k.put("2026-10-25", { [MOVED]: doc("a", "two\n") });
    expect(k.untold()).toEqual([]);
    expect(k.changed()).toEqual(["a"]);
  });

  it("is followed where the commit that moved it changed it too, and where two pages trade places", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("b", "b\n") });
    k.put("2026-10-10", { [A]: doc("b", "b\n"), [B]: doc("a", "changed\n") });
    expect(k.changed()).toEqual(["a"]);
  });

  it("isn't changed by the links its move rewrote, and neither is a page that links to it", () => {
    const k = kb();
    const links = (toB: string, own: string) => `See [b](${toB}#top) and ![a chart](${own}/chart.png).\n\n[ref]: ${toB} "B"\n\nThe [ref].\n`;
    const first = k.put("2026-10-01", {
      [A]: doc("a", links("b.md", "a.assets")),
      "knowledge/a.assets/chart.png": "png",
      [B]: doc("b", "Back to [a](a.md), [its chart](<a.assets/chart.png>) and [c](c.md).\n"),
      "knowledge/c.md": doc("c", "On [a](a.md).\n"),
    });
    k.record("c", "knowledge/c.md", first);
    k.remove(A, "knowledge/a.assets");
    k.put("2026-10-22", {
      [MOVED]: doc("a", links("../../b.md", "a.assets")),
      "knowledge/ops/deep/a.assets/chart.png": "png",
      [B]: doc("b", "Back to [a](ops/deep/a.md), [its chart](<ops/deep/a.assets/chart.png>) and [c](c.md).\n"),
      "knowledge/c.md": doc("c", "On [a](ops/deep/a.md).\n"),
    });
    expect([k.changed(), k.untold()]).toEqual([[], []]);
    // The same move with one word changed beside a link is a change.
    k.put("2026-10-24", { "knowledge/c.md": doc("c", "Off [a](ops/deep/a.md).\n") });
    expect(k.changed()).toEqual(["c"]);
  });

  it.each(["its own date", "a record"])("nor by a link put right in a later commit than the move: it leads where it did when the page was verified (%s)", (by) => {
    const k = kb();
    const first = k.put("2026-10-01", { [A]: doc("a", "[b](b.md)\n"), [B]: doc("b", "b\n") });
    if (by === "a record") k.record("a", A, first);
    k.remove(B);
    k.put("2026-10-22", { "knowledge/ops/b.md": doc("b", "b\n") });
    // Another page takes the path meanwhile, so the link led to it for a while.
    k.put("2026-10-23", { [B]: doc("c", "c\n", { last_verified: "2026-10-23" }) });
    k.put("2026-10-24", { [A]: doc("a", "[b](ops/b.md)\n") });
    expect([k.changed(), k.untold()]).toEqual([[], []]);
  });

  it("nor by the links to files whose names have spaces and parentheses, as a move writes them", () => {
    const k = kb();
    const [from, to] = ["knowledge/my page (1).md", "knowledge/ops/my page (1).md"];
    const body = "See [one](<my page (1).md>), [two](my%20page%20(1).md#top) and [three](my%20page%20%281%29.md \"3\").\n\n[four]: <my page (1).md>\n\n[four]\n";
    k.put("2026-10-01", { [A]: doc("a", body), [from]: doc("m", "m\n") });
    const moved = rewriteLinks(body, A, A, new Map([[from, to]]));
    if (!("body" in moved)) throw new Error("the move refused the links");
    expect(moved.rewritten).toBe(4);
    k.remove(from);
    k.put("2026-10-10", { [A]: doc("a", moved.body), [to]: doc("m", "m\n") });
    expect([k.changed(), k.untold()]).toEqual([[], []]);
  });

  it("a move that also points at another of its attachments, or another's of the same name, is a change", () => {
    const k = kb();
    const files = (at: string, link: string) => ({ [`knowledge/${at}.md`]: doc("a", `![x](${link})\n`), [`knowledge/${at}.assets/one.png`]: "1", [`knowledge/${at}.assets/two.png`]: "2" });
    k.put("2026-10-01", { ...files("a", "a.assets/one.png"), [B]: doc("b", "b\n"), "knowledge/b.assets/one.png": "3" });
    const moveTo = (at: string, link: string) => {
      k.remove(A, "knowledge/a.assets");
      k.put("2026-10-10", files(at, link));
      return k.changed();
    };
    expect(moveTo("moved", "moved.assets/one.png")).toEqual([]);
    k.put("2026-10-11", files("moved", "moved.assets/two.png"));
    expect(k.changed()).toEqual(["a"]);
    k.put("2026-10-12", files("moved", "b.assets/one.png"));
    expect(k.changed()).toEqual(["a"]);
  });

  it.each([
    ["another page", "[the guide](b.md)", "[the guide](c.md)"],
    ["another section", "[the guide](b.md#one)", "[the guide](b.md#two)"],
    ["another site", "[the guide](https://a.example.com)", "[the guide](https://b.example.com)"],
    ["a page that isn't there", "[the guide](b.md)", "[the guide](gone.md)"],
    ["a page, from one that wasn't there", "[the guide](gone.md)", "[the guide](b.md)"],
    ["out of a page, to another site", "[the guide](b.md)", "[the guide](https://b.example.com)"],
    ["another site, by an address that would resolve to the same page", "[the guide](b.md)", "[the guide](https://b.example.com/../../b.md)"],
  ])("a link pointed at %s is a change", (_, before, after) => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", `${before}\n`), [B]: doc("b", "b\n"), "knowledge/c.md": doc("c", "c\n") });
    k.put("2026-10-10", { [A]: doc("a", `${after}\n`) });
    expect(k.changed()).toEqual(["a"]);
  });
});

describe("the audience a page had when it was verified", () => {
  it.each(["its own date", "a record"])("one it's still for, or everyone, may be told; one it isn't for now may not: %s", (by) => {
    const cases: [then: string, now: string, says: boolean][] = [
      ["internal", "internal", true],
      ["platform", "platform", true],
      ["internal", "platform", true],
      ["platform", "internal", false],
      ["security", "platform", false],
    ];
    const k = kb();
    const pages = (body: string, i: 0 | 1) => Object.fromEntries(cases.map((c) => [`knowledge/${c[0]}-${c[1]}.md`, doc(`${c[0]}-${c[1]}`, body, { acl: c[i] })]));
    const first = k.put("2026-10-01", pages("one\n", 0));
    if (by === "a record") for (const [then, now] of cases) k.record(`${then}-${now}`, `knowledge/${then}-${now}.md`, first);
    k.put("2026-10-22", pages("two\n", 1));
    const { changed, untold } = k.result();
    expect([...changed].map((p) => p.id).sort()).toEqual(cases.flatMap(([then, now, says]) => (says ? [`${then}-${now}`] : [])).sort());
    expect([...untold].map((p) => p.id).sort()).toEqual(cases.flatMap(([then, now, says]) => (says ? [] : [`${then}-${now}`])).sort());
  });

  it("an audience in between is not told of", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n") });
    k.put("2026-10-05", { [A]: doc("a", "secret\n", { acl: "security" }) });
    k.put("2026-10-10", { [A]: doc("a", "one\n") });
    expect([k.changed(), k.untold()]).toEqual([[], []]);
  });
});

describe("what git and the files can throw at it", () => {
  it("reads the history the same whatever the person's git config, and whatever a file is called", () => {
    const k = kb();
    const names = ["knowledge/r\u00e9sum\u00e9.md", 'knowledge/a "quoted" name.md'];
    const files = (body: string) => Object.fromEntries(names.map((p, i) => [p, doc(`n${i}`, body)]));
    for (const [key, value] of Object.entries({ "diff.renames": "copies", "log.showSignature": "true", "core.quotePath": "true", "log.follow": "true", "diff.relative": "true", "core.abbrev": "7", "color.ui": "always", "log.showRoot": "false", "log.diffMerges": "off" })) k.git(["config", key, value]);
    k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("b", "one\n"), ...files("one\n") });
    k.remove(A);
    k.put("2026-10-10", { "knowledge/moved.md": doc("a", "one\n"), [B]: doc("b", "two\n"), ...files("two\n") });
    expect(k.changed()).toEqual(["b", "n0", "n1"]);
    expect(k.untold()).toEqual([]);
  });

  it("a link to a name with a line break isn't asked about, so can't be told, and puts no other page's answer out of step", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "[x](two%0Alines.md)\n"), [B]: doc("b", "[c](c.md)\n"), "knowledge/c.md": doc("c", "c\n") });
    k.remove("knowledge/c.md");
    k.put("2026-10-10", { [A]: doc("a", "[x](b.md)\n"), [B]: doc("b", "[c](deep/c.md)\n"), "knowledge/deep/c.md": doc("c", "c\n") });
    expect([k.changed(), k.untold()]).toEqual([[], ["a"]]);
  });

  it("a link to a page whose old version can't say which it was can't be told, and isn't a change", () => {
    const k = kb();
    const big = "knowledge/big.md";
    const raw = "knowledge/raw.md";
    k.put("2026-10-01", { [A]: doc("a", "[x](big.md)\n"), [B]: doc("b", "[x](raw.md)\n"), [big]: doc("big", `${"x".repeat(1024 * 1024)}\n`), [raw]: "Not adopted yet.\n" });
    k.put("2026-10-02", { [raw]: doc("raw", "Adopted.\n", { last_verified: "2026-10-02" }), [big]: doc("big", "x\n", { last_verified: "2026-10-02" }) });
    k.remove(big, raw);
    k.put("2026-10-10", {
      [A]: doc("a", "[x](ops/big.md)\n"),
      [B]: doc("b", "[x](ops/raw.md)\n"),
      "knowledge/ops/big.md": doc("big", "x\n", { last_verified: "2026-10-02" }),
      "knowledge/ops/raw.md": doc("raw", "Adopted.\n", { last_verified: "2026-10-02" }),
    });
    expect(k.changed()).toEqual([]);
    expect(k.untold()).toEqual(expect.arrayContaining(["a", "b"]));
  });

  it("a commit with an old date cuts the walk short: a change after it is told, and a page without one isn't called unchanged", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("b", "one\n") });
    k.put("2026-01-01", { "knowledge/c.md": doc("c", "c\n") });
    k.put("2026-10-10", { [A]: doc("a", "two\n"), "knowledge/c.md": doc("c", "c\n", { last_verified: "2026-10-10" }) });
    expect(k.untold()).toEqual(["b"]);
    expect(k.changed()).toEqual(["a"]);
  });

  it("a version too large to read can't say", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", `${"x".repeat(1024 * 1024)}\n`), [B]: doc("b", "one\n") });
    k.put("2026-10-10", { [A]: doc("a", "two\n"), [B]: doc("b", "two\n") });
    expect(k.untold()).toEqual(["a"]);
    expect(k.changed()).toEqual(["b"]);
    // Nor whether a page that turned up in the commit that took it away was it.
    k.remove(A);
    k.put("2026-10-11", { "knowledge/moved.md": doc("a", "two\n") });
    k.put("2026-10-12", { "knowledge/new.md": doc("new", "new\n", { last_verified: "2026-10-12" }) });
    expect(k.untold()).toEqual(["a"]);
    const big = kb();
    big.put("2026-10-01", { [A]: doc("a", `${"x".repeat(1024 * 1024)}\n`) });
    big.remove(A);
    big.put("2026-10-10", { [B]: doc("a", "two\n") });
    expect([big.changed(), big.untold()]).toEqual([[], ["a"]]);
  });

  it("past what may be read in all, the versions left out can't say", () => {
    const k = kb();
    const paths = Array.from({ length: 8 }, (_, i) => `knowledge/p${i}.md`);
    const files = (body: string) => Object.fromEntries(paths.map((p, i) => [p, doc(`p${i}`, body)]));
    k.put("2026-10-01", files(`${"one ".repeat(300)}\n`));
    k.put("2026-10-10", files("two\n"));
    const all = LIMITS.all;
    LIMITS.all = 4000;
    try {
      const { changed, untold } = k.result();
      expect(changed.size).toBeGreaterThan(0);
      expect(changed.size).toBeLessThan(4);
      expect(untold.size).toBe(8 - changed.size);
    } finally {
      LIMITS.all = all;
    }
    expect(k.untold()).toEqual([]);
  });

  it("a partial clone lacks the old versions: they can't say, and nothing is fetched for them", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("b", "one\n") });
    k.put("2026-10-10", { [A]: doc("a", "two\n") });
    k.git(["config", "uploadpack.allowFilter", "true"]);
    k.git(["config", "uploadpack.allowAnySHA1InWant", "true"]);
    const partial = mkdtempSync(join(tmpdir(), "docsworth-partial-"));
    cleanups.push(() => rmSync(partial, { recursive: true, force: true }));
    k.git(["clone", "-q", "--filter=blob:none", `file://${k.root}`, partial]);
    const missing = () => k.git(["-C", partial, "rev-list", "--objects", "--all", "--missing=print"]).split("\n").filter((l) => l.startsWith("?")).length;
    const before = missing();
    expect(before).toBeGreaterThan(0);
    const { changed, untold } = changedSinceVerified(loadRepo(partial, undefined, { now: NOW }), NOW);
    expect([[...changed], [...untold].map((p) => p.id)]).toEqual([[], ["a"]]);
    expect(missing()).toBe(before);
  });

  it("an uncommitted edit counts for a page verified by a record too: it's the text agents are given", () => {
    const k = kb();
    k.record("a", A, k.put("2026-10-01", { [A]: doc("a", "one\n") }));
    k.write({ [A]: doc("a", "edited in the checkout\n") });
    expect(k.changed()).toEqual(["a"]);
  });
});

describe("why a page can't be told of", () => {
  const UNREAD = "a version can't be read: too large, with broken frontmatter, or not in this clone";
  const DATES = "the commit that set the verified date, or one since, is dated earlier itself";
  const UNLIKE = "not committed as a page yet: the last commit's file there has another id, or none";
  const FETCH = "the version that was verified isn't in this clone: run `git fetch`";

  it("one verified in the checkout, with the date its last commit gave it days before (an on-call team's first run, 2026-12-30)", () => {
    const k = kb();
    // Adopted, so dated, on 1 October, in a commit dated two days earlier; then verified, not committed.
    k.put("2026-09-29", { [A]: doc("a", "one\n", { status: "draft" }), [B]: doc("b", "one\n", { status: "draft", last_verified: "2026-02-10" }) });
    k.write({ [A]: doc("a", "one\n"), [B]: doc("b", "one\n") });
    expect(k.why()).toEqual({ [A]: DATES });
  });

  it("one whose frontmatter, or whose file, no commit has yet", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: "# One\n", [B]: doc("b", "one\n") });
    k.write({ [A]: doc("a", "# One\n"), "knowledge/new.md": doc("new", "new\n") });
    expect(k.why()).toEqual({ [A]: UNLIKE, "knowledge/new.md": "no commit has a file at that path yet" });
  });

  it("one whose frontmatter was broken in the version its record names", () => {
    const k = kb();
    k.record("a", A, k.put("2026-10-01", { [A]: doc("a", "one\n", { type: "no-such" }) }));
    k.put("2026-10-02", { [A]: doc("a", "one\n") });
    expect(k.why()).toEqual({ [A]: UNREAD });
  });

  it("one whose commits git won't list", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n") });
    k.git(["config", "diff.algorithm", "no-such"]);
    expect(k.why()).toEqual({ [A]: "git couldn't read the history, which takes git 2.31 or later" });
  });

  it("one whose record's version isn't in the clone, is ahead of the checkout, or is another page's", () => {
    const k = kb();
    const files = (body: string) => Object.fromEntries(["a", "b", "c"].map((id) => [`knowledge/${id}.md`, doc(id, body)]));
    const old = k.put("2026-10-01", files("one\n"));
    const ahead = k.put("2026-10-10", { [B]: doc("b", "two\n") });
    k.record("a", A, "a".repeat(40));
    k.record("b", B, ahead);
    k.record("c", A, old);
    k.git(["reset", "-q", "--hard", old]);
    expect(k.why()).toEqual({ [A]: FETCH, [B]: "this checkout is behind the version that was verified: pull the default branch", "knowledge/c.md": "the file that was verified was another page's" });
  });

  it("one with another audience then, one too large to read, one whose link can't be followed back, and one whose id another has", () => {
    const k = kb();
    const [big, link] = ["knowledge/big.md", "knowledge/link.md"];
    k.put("2026-10-01", { [A]: doc("a", "one\n", { acl: "platform" }), [B]: doc("b", "one\n"), [big]: doc("big", `${"x".repeat(1024 * 1024)}\n`), [link]: doc("link", "[x](two%0Alines.md)\n") });
    k.put("2026-10-10", { [A]: doc("a", "two\n"), [big]: doc("big", "two\n"), [link]: doc("link", "[x](b.md)\n"), "knowledge/copy.md": doc("b", "a copy\n") });
    expect(k.why()).toEqual({
      [A]: "had another audience when verified",
      [big]: UNREAD,
      [link]: "where a link in the text led when it was verified can't be told",
      "knowledge/copy.md": "another page has the same id",
    });
  });

  it("`stale` names three pages for each reason and counts the rest, a team's alone where one is asked for", () => {
    const k = kb();
    const paths = ["c", "d", "e", "f"].map((id) => `knowledge/${id}.md`);
    k.put("2026-10-01", { [A]: doc("a", "one\n"), ...Object.fromEntries(paths.map((p) => [p, "# Not a page yet\n"])) });
    k.write({ [B]: doc("b", "new\n"), ...Object.fromEntries(paths.map((p) => [p, doc(p.slice(10, 11), "# One\n")])) });
    const { repo } = k.result();
    expect(untoldLines(repo, NOW)).toEqual([
      "couldn't tell whether 5 citable pages changed since being verified:",
      `  ${B}: no commit has a file at that path yet`,
      `  ${paths.slice(0, 3).join(", ")} and 1 more: ${UNLIKE}`,
    ]);
    expect(untoldLines(repo, NOW, "platform")).toHaveLength(3);
    expect(untoldLines(repo, NOW, "payments")).toEqual([]);
  });

  it("every page, where the folder's history can't say: not its repository's top, shallow, or no git", () => {
    const why = (root: string) => [...changedSinceVerified(loadRepo(root, undefined, { now: NOW }), NOW).why.values()];
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n") });
    k.put("2026-10-10", { [A]: doc("a", "two\n") });
    const shallow = mkdtempSync(join(tmpdir(), "docsworth-shallow-"));
    cleanups.push(() => rmSync(shallow, { recursive: true, force: true }));
    k.git(["clone", "-q", "--depth", "1", `file://${k.root}`, shallow]);
    expect(why(shallow)).toEqual(["this clone is shallow: run `git fetch --unshallow`"]);
    const outer = kb();
    outer.put("2026-10-01", Object.fromEntries([[".knowledge/config.yaml", CONFIG], ["CODEOWNERS", OWNERS], [A, doc("a", "one\n")]].map(([p, text]) => [`docs/kb/${p}`, text!])));
    expect(why(join(outer.root, "docs/kb"))).toEqual(["this folder isn't the top of its git repository"]);
    // A partial clone, by what its config says, with a git too old to be told to fetch nothing.
    k.git(["config", "remote.origin.promisor", "true"]);
    const bin = mkdtempSync(join(tmpdir(), "docsworth-old-git-"));
    cleanups.push(() => rmSync(bin, { recursive: true, force: true }));
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\n[ "$3" = --version ] && echo "git version 2.40.0" && exit\nexec "${real}" "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      expect(why(k.root)).toEqual(["this is a partial clone, and this git could fetch what it lacks: use git 2.46 or later, or a full clone"]);
    } finally {
      vi.unstubAllEnvs();
    }
    rmSync(join(k.root, ".git"), { recursive: true });
    expect(why(k.root)).toEqual(["this folder is in no git repository with a commit git can read"]);
  });
});

describe("where there's no flag", () => {
  it("a page that isn't citable says why instead: a draft, deprecated, overdue, or nobody's", () => {
    const k = kb();
    const all = (body: string) => ({
      "knowledge/draft.md": doc("draft", body, { status: "draft" }),
      "knowledge/old.md": doc("old", body, { status: "deprecated" }),
      "knowledge/late.md": doc("late", body, { review_every: "14d" }),
      "knowledge/lost.md": doc("lost", body, { owner_team: "nobody" }),
      [A]: doc("a", body),
    });
    k.put("2026-10-01", all("one\n"));
    k.put("2026-10-10", all("two\n"));
    expect(k.changed()).toEqual(["a"]);
  });

  it("local mode: a folder's change waits as a draft instead", () => {
    const k = kb(CONFIG.replace("  repo: acme/knowledge\n", ""));
    k.put("2026-10-01", { [A]: doc("a", "one\n") });
    k.put("2026-10-10", { [A]: doc("a", "two\n") });
    expect([k.changed(), k.untold()]).toEqual([[], []]);
  });

  it("a shallow clone, and a folder inside another repository's checkout, can't be told", () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "one\n") });
    k.put("2026-10-10", { [A]: doc("a", "two\n") });
    const shallow = mkdtempSync(join(tmpdir(), "docsworth-shallow-"));
    cleanups.push(() => rmSync(shallow, { recursive: true, force: true }));
    k.git(["clone", "-q", "--depth", "1", `file://${k.root}`, shallow]);
    const at = (root: string) => {
      const { changed, untold } = changedSinceVerified(loadRepo(root, undefined, { now: NOW }), NOW);
      return [[...changed], [...untold].map((p) => p.id)];
    };
    expect(at(shallow)).toEqual([[], ["a"]]);

    const outer = kb();
    const inner = join(outer.root, "docs/kb");
    mkdirSync(join(inner, ".knowledge"), { recursive: true });
    mkdirSync(join(inner, "knowledge"), { recursive: true });
    writeFileSync(join(inner, ".knowledge/config.yaml"), CONFIG);
    writeFileSync(join(inner, "CODEOWNERS"), OWNERS);
    // The outer repository has a page of that path and id too: not this one's history.
    outer.put("2026-10-01", { [`docs/kb/${A}`]: doc("a", "one\n"), [A]: doc("a", "the outer one\n") });
    outer.put("2026-10-10", { [`docs/kb/${A}`]: doc("a", "two\n") });
    expect(at(inner)).toEqual([[], ["a"]]);
  });

  it("no git at all", () => {
    const root = mkdtempSync(join(tmpdir(), "docsworth-nogit-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    for (const [path, text] of Object.entries({ ".knowledge/config.yaml": CONFIG, CODEOWNERS: OWNERS, [A]: doc("a", "one\n") })) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const { changed, untold } = changedSinceVerified(loadRepo(root, undefined, { now: NOW }), NOW);
    expect([changed.size, untold.size]).toEqual([0, 1]);
  });

  it("two pages with one id: only the one the id names is held to its record", () => {
    const k = kb();
    const first = k.put("2026-10-01", { [A]: doc("a", "one\n"), [B]: doc("a", "a copy\n") });
    k.record("a", A, first);
    expect(k.changed()).toEqual([]);
  });
});

describe("what it costs", () => {
  /** The git commands `run` starts. */
  function gitCalls(root: string, run: () => void): string[] {
    const trace = join(root, "..", `trace-${Math.random().toString(36).slice(2)}`);
    cleanups.push(() => rmSync(trace, { force: true }));
    process.env.GIT_TRACE = trace;
    try {
      run();
    } finally {
      delete process.env.GIT_TRACE;
    }
    try {
      return readFileSync(trace, "utf8").split("\n").flatMap((l) => /trace: built-in: git (\S+)/.exec(l)?.[1] ?? []);
    } catch {
      return [];
    }
  }

  it("as many git calls for sixty changed pages as for three, once a load, and none as the pages load", () => {
    const calls = [3, 60].map((n) => {
      const k = kb();
      const paths = Array.from({ length: n }, (_, i) => `knowledge/p${i}.md`);
      const files = (body: (i: number) => string) => Object.fromEntries(paths.map((p, i) => [p, doc(`p${i}`, body(i))]));
      const first = k.put("2026-10-01", files(() => "one\n"));
      for (let i = 0; i < n; i += 3) k.record(`p${i}`, paths[i]!, first);
      k.put("2026-10-25", files((i) => `two [x](p${(i + 1) % n}.md)\n`));
      k.put("2026-10-26", { "knowledge/deep/x.md": doc("x", "x\n") });
      const repo = loadRepo(k.root, undefined, { now: NOW });
      const loading = gitCalls(k.root, () => void loadRepo(k.root, undefined, { now: NOW }));
      const first1 = gitCalls(k.root, () => expect(changedSinceVerified(repo, NOW).changed.size).toBe(n));
      expect(gitCalls(k.root, () => void changedSinceVerified(repo, NOW))).toEqual([]);
      return { loading, first1 };
    });
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[0]!.first1.length).toBeGreaterThan(2);
    expect(calls[0]!.first1.length).toBeLessThanOrEqual(9);
    expect(calls[0]!.loading).not.toContain("log");
  });
});
