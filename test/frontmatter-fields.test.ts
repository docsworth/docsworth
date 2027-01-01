import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { checkFields, setFields, WriteError } from "../src/core/writes.js";

// propose_edit's `frontmatter`: the five fields a person may change, set on the file as it is on
// the default branch, every other byte of it kept.

const REQUIRED: Record<string, string> = { title: "T", id: "rb-x", type: "runbook", status: "canonical", owner_team: "platform", last_verified: "2026-10-15", review_every: "90d" };
/**
 * A page whose frontmatter is `fm`, after the required fields it doesn't set (so the page is
 * valid and the self-check's schema check passes): those go first, so a key `setFields` adds
 * lands after everything `fm` holds.
 */
const page = (fm: string, body = "# T\n\nBody.\n", eol = "\n") => {
  const has = new Set([...fm.matchAll(/^"?([a-z_]+)"?:/gm)].map((m) => m[1]));
  const fill = Object.entries(REQUIRED).filter(([k]) => !has.has(k)).map(([k, v]) => `${k}: ${v}${eol}`).join("");
  return `---${eol}${fill}${fm}${eol}---${eol}${body}`;
};
/** A page with no fill: exactly these lines. */
const raw = (fm: string) => `---\n${fm}\n---\n# T\n`;
const BASE = ["title: Deploy to production", "id: rb-deploy-prod", "type: runbook", "status: canonical", "owner_team: platform", "last_verified: 2026-10-15", "review_every: 90d"];
const base = (...extra: string[]) => page([...BASE, ...extra].join("\n"));

/** The refusal `setFields` or `checkFields` throws, as message text. */
const refusal = (f: () => unknown) => {
  try {
    f();
  } catch (err) {
    expect(err).toBeInstanceOf(WriteError);
    return (err as Error).message;
  }
  throw new Error("expected a refusal");
};

describe("setFields", () => {
  it("changes one value and keeps that line's comment, and every other byte", () => {
    const src = page("title: T # shown in search\nid: x\nstatus: canonical # required\nreview_every: 90d   # quarterly");
    expect(setFields(src, { status: "deprecated" })).toBe(page("title: T # shown in search\nid: x\nstatus: deprecated # required\nreview_every: 90d   # quarterly"));
  });

  it("keeps CRLF, and the comment stays on its line (the stringifier ends with a line break)", () => {
    const src = page("title: T\r\nstatus: canonical # required\r\nreview_every: 90d", "Body.\r\n", "\r\n");
    expect(setFields(src, { status: "deprecated", review_every: "30d" })).toBe(page("title: T\r\nstatus: deprecated # required\r\nreview_every: 30d", "Body.\r\n", "\r\n"));
  });

  it("quotes a title that needs it, and only then", () => {
    expect(setFields(base(), { title: "Deploy: prod" })).toBe(base().replace("title: Deploy to production", 'title: "Deploy: prod"'));
    expect(setFields(base(), { title: "Deploy, again" })).toBe(base().replace("title: Deploy to production", "title: Deploy, again"));
  });

  it.each(["yes", "no", "on", "2026-01-01", "null", "1e3", "true", "~", "*star", "&anchor", "!tag", "# hash", "@team", "it's", '"quoted"'])(
    "writes %j so YAML 1.2 and YAML 1.1 both read it back as that string",
    (title) => {
      const out = setFields(base(), { title });
      const line = out.split("\n").find((l) => l.startsWith("title:"))!;
      expect(parseYaml(line, { schema: "core" }).title).toBe(title);
      expect(parseYaml(line, { version: "1.1" }).title).toBe(title);
    },
  );

  it("replaces a quoted or multi-line value whole", () => {
    expect(setFields(page('title: "Old: one"\nid: x'), { title: "New" })).toBe(page("title: New\nid: x"));
    expect(setFields(page("title: one\n  two\nid: x"), { title: "New" })).toBe(page("title: New\nid: x"));
  });

  it("replaces a folded or literal description, keeping the line break that ends it", () => {
    expect(setFields(page("title: T\ndescription: >\n  folded one\n  two\nstatus: draft"), { description: "One line." })).toBe(
      page("title: T\ndescription: One line.\nstatus: draft"),
    );
    expect(setFields(page("title: T\ndescription: |\n  a\n  b\n"), { description: "One." })).toBe(page("title: T\ndescription: One.\n"));
  });

  it("keeps a block scalar's header comment on its line (Codex branch review)", () => {
    expect(setFields(page("title: T\ndescription: > # used by search\n  folded one\n  two\nstatus: draft"), { description: "One line." })).toBe(
      page("title: T\ndescription: One line. # used by search\nstatus: draft"),
    );
    expect(setFields(page("title: T\ndescription: |-2   # literal\r\n  a\r\nstatus: draft".replace(/\r\n/g, "\n")), { description: "One." })).toBe(
      page("title: T\ndescription: One.   # literal\nstatus: draft"),
    );
  });

  it("fills an empty value, keeping its comment apart", () => {
    expect(setFields(page("title: T\ndescription:\nstatus: draft"), { description: "Now." })).toBe(page("title: T\ndescription: Now.\nstatus: draft"));
    expect(setFields(page("title: T\ndescription: # none yet\nstatus: draft"), { description: "Now." })).toBe(
      page("title: T\ndescription: Now. # none yet\nstatus: draft"),
    );
  });

  it("adds a missing description as the block's last line, with its line ending", () => {
    expect(setFields(base(), { description: "Promote a build." })).toBe(base("description: Promote a build."));
    const crlf = page("title: T\r\nid: x", "B\r\n", "\r\n");
    expect(setFields(crlf, { description: "D" })).toBe(page("title: T\r\nid: x\r\ndescription: D", "B\r\n", "\r\n"));
  });

  it("removes a description, its comment and its lines", () => {
    expect(setFields(base("description: Old. # stale", "applies_to: [svc]"), { description: null })).toBe(base("applies_to: [svc]"));
    expect(setFields(base("description: >\n  two\n  lines"), { description: null })).toBe(base());
    expect(setFields(page("title: T\r\ndescription: x\r\nid: y", "B\r\n", "\r\n"), { description: null })).toBe(
      page("title: T\r\nid: y", "B\r\n", "\r\n"),
    );
  });

  it("keeps supersedes, applies_to, unknown keys and comment lines as they are", () => {
    const fm = ["title: T", "type: runbook", "# replaced the legacy runbook", "supersedes: [rb-secret, rb-other] # both", "applies_to:", "  - service:payments", "sidebar_position: 3", "status: canonical"].join("\n");
    expect(setFields(page(fm), { status: "deprecated", type: "guide" })).toBe(page(fm.replace("status: canonical", "status: deprecated").replace("type: runbook", "type: guide")));
  });

  it("leaves a field that's already the value alone, byte for byte", () => {
    const src = page('title: T\nstatus: "deprecated" # retired\nreview_every: 90d');
    expect(setFields(src, { status: "deprecated" })).toBe(src);
    expect(setFields(src, { status: "deprecated", review_every: "30d" })).toBe(page('title: T\nstatus: "deprecated" # retired\nreview_every: 30d'));
    expect(setFields(base(), { description: null })).toBe(base());
  });

  it.each(["description:", "description: !!str", "description: # none yet", "description: Old.", "description: |\n  a\n  b"])(
    "removes %j and only its own lines, keeping a comment line after it (Codex branch review)",
    (line) => {
      expect(setFields(page(`title: T\n${line}\n# keep me\nstatus: draft`), { description: null })).toBe(page("title: T\n# keep me\nstatus: draft"));
      expect(setFields(page(`title: T\r\n${line.replace(/\n/g, "\r\n")}\r\n# keep me\r\nstatus: draft`, "B\r\n", "\r\n"), { description: null })).toBe(
        page("title: T\r\n# keep me\r\nstatus: draft", "B\r\n", "\r\n"),
      );
    },
  );

  it("removes an empty description: key, which the schema refuses, so a page can be fixed field by field (self-review)", () => {
    expect(setFields(page("title: T\ndescription:\nid: x"), { description: null })).toBe(page("title: T\nid: x"));
  });

  it("keeps the body byte for byte, a `---` in it included", () => {
    const body = "# T\n\n---\nstatus: canonical\n---\n";
    expect(setFields(base().replace("# T\n\nBody.\n", body), { status: "draft" })).toBe(base().replace("status: canonical", "status: draft").replace("# T\n\nBody.\n", body));
  });

  it.each([
    ["a flow mapping", raw("{title: T, status: canonical}")],
    ["an anchor and an alias", page("title: &t T\nstatus: canonical\nid: *t")],
    ["a duplicate key", page("title: T\nstatus: canonical\nstatus: draft")],
    ["a quoted key", page('title: T\n"status": canonical')],
    ["YAML that doesn't parse", raw("title: T\nstatus: [rb-secret-runbook\nid: x")],
  ])("refuses %s, and says nothing of the YAML", (_, src) => {
    const message = refusal(() => setFields(src, { status: "deprecated" }));
    expect(message).toBe("this page's frontmatter on the default branch can't be changed field by field; edit the page's text with `edits` instead");
    expect(message).not.toMatch(/secret|line \d|column/);
  });

  it("refuses a page with no frontmatter block", () => {
    expect(refusal(() => setFields("# Just a body\n", { status: "draft" }))).toBe("page has no frontmatter block");
  });

  it("refuses a value that isn't a single scalar (a list where a title goes)", () => {
    expect(refusal(() => setFields(page("title: [a, b]\nid: x"), { title: "T" }))).toBe(
      "this page's frontmatter on the default branch can't be changed field by field; edit the page's text with `edits` instead",
    );
  });

  it("refuses a page whose frontmatter is over the limit already, before parsing it, even for a change that would shrink it (self-review)", () => {
    // Removing the description would bring it under: only the check on the input refuses this.
    const big = page(`title: T\ndescription: ${"x".repeat(16 * 1024)}`);
    expect(refusal(() => setFields(big, { description: null }))).toMatch(/frontmatter is over 16 KB/);
  });

  it("refuses a change that takes the frontmatter over the limit (self-review)", () => {
    const fm = page("title: T\nnotes: x");
    const src = fm.slice(4, fm.indexOf("\n---\n"));
    // Just under the limit, until a description of 200 characters is added.
    const under = page(`title: T\nnotes: ${"x".repeat(16 * 1024 - Buffer.byteLength(src, "utf8") - 10)}`);
    expect(() => setFields(under, { status: "draft" })).not.toThrow();
    expect(refusal(() => setFields(under, { description: "d".repeat(200) }))).toMatch(/frontmatter is over 16 KB/);
  });

  it("refuses when another field is invalid on the default branch, naming only that field", () => {
    const src = base().replace("review_every: 90d", "review_every: quarterly");
    expect(refusal(() => setFields(src, { status: "draft" }))).toBe(
      "`review_every` isn't valid on the default branch, so this page needs its owners to fix that first",
    );
  });

  it("self-checks the result: a serializer that writes a value wrong is refused, not written", () => {
    const naive = (v: string) => v; // writes every value plain, quoting nothing
    // Read back as a mapping, not the title given.
    expect(refusal(() => setFields(base(), { title: "Deploy: prod" }, naive))).toBe("couldn't set `title` exactly; edit the page's text with `edits` instead");
    // A second key smuggled in through the value.
    expect(refusal(() => setFields(base(), { title: "T\nacl: security" }, naive))).toBe("couldn't set `title` exactly; edit the page's text with `edits` instead");
    // A date where a string goes, for YAML 1.1 readers.
    expect(refusal(() => setFields(base(), { title: "2026-01-01" }, naive))).toBe("couldn't set `title` exactly; edit the page's text with `edits` instead");
  });

  it("self-checks the other fields: a value that reads back right but adds a key is refused", () => {
    const smuggles = (v: string) => `${v}\nacl: security`; // the title reads back as given
    expect(refusal(() => setFields(base(), { title: "T" }, smuggles))).toBe("couldn't set `title` exactly; edit the page's text with `edits` instead");
  });

  it("self-checks the body: a value that closes the block early is refused", () => {
    // The frontmatter then reads as before plus the description, and the body has changed.
    const closes = (v: string) => `${v}\n---\nInjected`;
    expect(refusal(() => setFields(base(), { description: "D" }, closes))).toBe("couldn't set `description` exactly; edit the page's text with `edits` instead");
  });
});

describe("removing two fields at once", () => {
  const head = "title: T\nid: t\ntype: runbook\nstatus: canonical\nowner_team: platform\nlast_verified: 2026-10-14\nreview_every: 90d";
  const both = { description: null, source_of_truth: null };
  it.each([
    ["the last two lines", [head, "description: d", "source_of_truth: page"], [head]],
    ["the same the other way about", [head, "source_of_truth: page", "description: d # why"], [head]],
    ["two apart, one of them last", [head, "description: d", "acl: internal", "source_of_truth: page"], [head, "acl: internal"]],
    ["two together, not last", [head, "description: d", "source_of_truth: page", "acl: internal"], [head, "acl: internal"]],
    ["a comment between them, which stays", [head, "description: d", "# about", "source_of_truth: page"], [head, "# about"]],
  ])("%s", (_, before, after) => {
    for (const eol of ["\n", "\r\n"]) {
      const file = (lines: string[]) => `---\n${lines.join("\n")}\n---\n# Body\n`.replace(/\n/g, eol);
      expect(setFields(file(before), both)).toBe(file(after));
    }
  });
});

describe("checkFields", () => {
  it("takes the five fields, description null included", () => {
    const f = { title: "T", type: "guide", status: "deprecated", review_every: "12w", description: null };
    expect(checkFields(f)).toEqual(f);
  });

  it.each([
    [{}, "`frontmatter` is empty"],
    [[], "`frontmatter` must be an object of fields"],
    [null, "`frontmatter` must be an object of fields"],
    [{ status: "retired" }, "`status` must be canonical, draft or deprecated"],
    [{ type: "faq" }, "`type` must be runbook, adr, service, guide or policy"],
    [{ review_every: "90 days" }, "`review_every` must be a period like 30d, 12w, 6m or 1y"],
    [{ review_every: "0d" }, "`review_every` must be a period like 30d, 12w, 6m or 1y"],
    [{ title: "" }, "`title` must be one line of 1 to 200 characters"],
    [{ title: "   " }, "`title` must be one line of 1 to 200 characters"],
    [{ title: "x".repeat(201) }, "`title` must be one line of 1 to 200 characters"],
    [{ title: "a\nacl: security" }, "`title` must be one line of 1 to 200 characters"],
    // NEL, a line break to YAML 1.1 readers, and the rest of C1 (self-review).
    [{ title: "Deploy\u0085acl: security" }, "`title` must be one line of 1 to 200 characters"],
    [{ description: "a\u009bb" }, "`description` must be one line of 1 to 280 characters, or null to remove it"],
    [{ title: "a\u2028b" }, "`title` must be one line of 1 to 200 characters"],
    [{ title: 7 }, "`title` must be one line of 1 to 200 characters"],
    [{ description: "x".repeat(281) }, "`description` must be one line of 1 to 280 characters, or null to remove it"],
    [{ description: "a\tb" }, "`description` must be one line of 1 to 280 characters, or null to remove it"],
    [{ description: "" }, "`description` must be one line of 1 to 280 characters, or null to remove it"],
    [{ acl: "security" }, "propose_edit may not change `acl`"],
    [{ owner_team: "security" }, "propose_edit may not change `owner_team`"],
    [{ id: "x" }, "propose_edit may not change `id`"],
    [{ last_verified: "2026-11-02" }, "propose_edit may not change `last_verified`; owners bump it with the verify tool"],
    [{ applies_to: [] }, "`frontmatter` can't change `applies_to`; edit the page's text with `edits` instead"],
    [{ supersedes: [] }, "`supersedes` must be `{ add, remove }`, each a list of page ids"],
    [{ sidebar_position: 1 }, "`frontmatter` takes only title, type, status, review_every, description, source_of_truth, sources and supersedes"],
  ])("refuses %j", (fields, message) => {
    expect(refusal(() => checkFields(fields))).toBe(message);
  });
});
