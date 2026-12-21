import { describe, expect, it } from "vitest";
import { claimedByOpenDraft, DRAFT_SLUG_MAX, draftBranchId, draftSlug, flatIndex, numbered, stemsOf } from "../src/core/draft-name.js";
import { branchName } from "../src/core/writes.js";

describe("draftSlug: the title's whole words, up to 40 characters", () => {
  it("keeps a short title whole", () => {
    expect(draftSlug("Drain a Kafka partition")).toBe("drain-a-kafka-partition");
    // A filler word is dropped only where the cut left it at the end.
    expect(draftSlug("Plan a")).toBe("plan-a");
  });

  it("cuts a long title at a word boundary, never mid-word", () => {
    // Round 6's harvest: `slice(0, 40)` gave `deploy-a-commit-railway-skipped-and-chec`.
    const slug = draftSlug("Deploy a commit Railway skipped and check its status afterwards");
    expect(slug).toBe("deploy-a-commit-railway-skipped");
    expect(slug.length).toBeLessThanOrEqual(DRAFT_SLUG_MAX);
  });

  it("drops the filler words the cut leaves at the end, and keeps a word that isn't one", () => {
    expect(draftSlug("Restart the worker pool when the jobs in the region stall")).toBe("restart-the-worker-pool-when-the-jobs");
    expect(draftSlug("Restart worker pools and queues of the a region")).toBe("restart-worker-pools-and-queues");
    expect(draftSlug("Rotate the signing keys for the payments service of record now")).toBe("rotate-the-signing-keys-for-the-payments");
  });

  it("takes a 40-character slug whole, and cuts a first word longer than 40", () => {
    const forty = "abcdefghij-abcdefghij-abcdefghij-abcdefg";
    expect(forty.length).toBe(40);
    expect(draftSlug(forty)).toBe(forty);
    expect(draftSlug("x".repeat(55))).toBe("x".repeat(40));
    expect(draftSlug(`${"y".repeat(45)} tail`)).toBe("y".repeat(40));
  });

  it("is `page` when the title has no letter or digit it can keep, and never starts or ends with a dash", () => {
    expect(draftSlug("日本語のタイトル")).toBe("page");
    expect(draftSlug("  --  ")).toBe("page");
    expect(draftSlug("— Café: déjà vu! —")).toBe("cafe-deja-vu");
    for (const t of ["a".repeat(39) + " b c", "word ".repeat(20), "x-".repeat(30)]) expect(draftSlug(t)).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });
});

describe("numbered names", () => {
  it("is the stem, then -2, -3", () => {
    expect([1, 2, 3].map((n) => numbered("foo", n))).toEqual(["foo", "foo-2", "foo-3"]);
  });
});

describe("draftBranchId: the id a draft's branch was opened for, read exactly", () => {
  const at = new Date("2026-11-02T10:11:12Z");
  it("reads back what branchName builds", () => {
    for (const id of ["rb-foo", "rb-foo-2", "svc-payments-index", "guide-2026-11-02"]) expect(draftBranchId(branchName("draft", id, at))).toBe(id);
  });

  it("reads nothing from another verb's branch, or one without the timestamp and nonce", () => {
    expect(draftBranchId(branchName("propose", "rb-foo", at))).toBeNull();
    expect(draftBranchId("docsworth/draft/rb-foo")).toBeNull();
    expect(draftBranchId("docsworth/draft/rb-foo-20261102T101112")).toBeNull();
    expect(draftBranchId("refs/heads/docsworth/draft/rb-foo-20261102T101112-abcdef")).toBeNull();
    expect(draftBranchId("docsworth/draft/RB-Foo-20261102T101112-abcdef")).toBeNull();
  });

  it("doesn't take a numbered id for its bare stem", () => {
    expect(draftBranchId("docsworth/draft/rb-foo-2-20261102T101112-abcdef")).toBe("rb-foo-2");
  });
});

describe("stemsOf: what an id names its file by, under each type's prefix", () => {
  it("strips the prefix it starts with", () => {
    expect(stemsOf("rb-foo")).toEqual(["foo"]);
    expect(stemsOf("guide-foo")).toEqual(["foo"]);
    expect(stemsOf("svc-payments")).toEqual(["payments"]);
    expect(stemsOf("rb-payments-foo")).toEqual(["payments-foo"]);
    expect(stemsOf("adr-0001-foo")).toEqual([]);
  });
});

describe("claimedByOpenDraft: a path an open draft could be at", () => {
  const S = new Set(["foo", "index"]);
  it("claims a flat-layout path by its file name", () => {
    expect(claimedByOpenDraft("knowledge/runbooks/foo.md", S)).toBe(true);
    expect(claimedByOpenDraft("knowledge/guides/deep/foo.md", S)).toBe(true);
    expect(claimedByOpenDraft("knowledge/runbooks/foo-2.md", S)).toBe(false);
  });

  it("claims a service's index.md by its directory's name, never by `index`", () => {
    expect(claimedByOpenDraft("knowledge/services/foo/index.md", S)).toBe(true);
    // An open draft of a page named `index` can't be at a service's index.md (flatIndex), so it claims none.
    expect(claimedByOpenDraft("knowledge/services/bar/index.md", S)).toBe(false);
  });
});

describe("flatIndex: only a service in its own directory is an index.md", () => {
  it("reserves the stem `index` in the flat layout, for every type and a service given a dir", () => {
    expect(flatIndex("index", { type: "guide" })).toBe(true);
    expect(flatIndex("index", { type: "service", dir: "services/foo" })).toBe(true);
    expect(flatIndex("index", { type: "service" })).toBe(false);
    expect(flatIndex("index-2", { type: "guide" })).toBe(false);
    expect(flatIndex("payments-index", { type: "runbook" })).toBe(false);
  });
});
