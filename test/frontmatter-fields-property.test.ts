import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { EDITABLE_FIELDS, type FieldChanges, isOneLine, setFields } from "../src/core/writes.js";

// setFields over random frontmatter blocks and random field changes. The expected lines come
// from the generator, which builds each block from parts it knows (a key's lines, and what
// follows its value on its line), never from setFields' own reading of YAML ranges.

/** A small seeded generator (mulberry32), so a failure prints a case that can be replayed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Part {
  /** The field these lines hold; null for a comment line. */
  key: string | null;
  lines: string[];
  /** What follows the value on the key's line: spaces and a comment, or nothing. */
  after: string;
}

interface Case {
  text: string;
  body: string;
  eol: string;
  parts: Part[];
  change: FieldChanges;
}

const TITLES = ["Deploy to production", "Deploy: prod", "yes", "no", "2026-01-01", "null", "~", "*star", "&anchor", "!tag", "%pct", "@team", "`tick`", "- dash", "? q", "a #b", "a # b", "it's", '"q"', "'s'", "[x]", "{x}", "x, y", "trailing ", " leading", "ü unicode", "emoji 🚀", "1e3", "0x1F", "true", "[restricted page]"];
const CHARS = "abcXYZ 019:#'\"-?*&!%@`,[]{}|>.~/ü";
const UNITS = "dwmy";
const TRUTHS = ["page", "code", "https://docs.example.com/d/a%20b?x=1&y=:#h=true", "http://h/'q'/{a},[b]", "https://example.com/#"];

function generate(r: () => number, seed: number): Case {
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const chance = (p: number) => r() < p;
  const eol = chance(0.3) ? "\r\n" : "\n";
  const word = () => Array.from({ length: 1 + Math.floor(r() * 12) }, () => pick([...CHARS])).join("");
  const text = () => (chance(0.5) ? pick(TITLES) : word());
  // What a value may be written as, in YAML the core schema reads back as the same string.
  const quoted = (v: string) => (chance(0.5) ? JSON.stringify(v) : `'${v.replace(/'/g, "''")}'`);
  const simple = (v: string) => (/^[A-Za-z][A-Za-z ]*[A-Za-z]$/.test(v) && chance(0.6) ? v : quoted(v));
  const comment = () => (chance(0.3) ? `${" ".repeat(1 + Math.floor(r() * 3))}# c${Math.floor(r() * 9)}` : "");
  const scalar = (key: string, v: string): Part => {
    const after = comment();
    return { key, lines: [`${key}: ${v}${after}`], after };
  };

  const parts: Part[] = [];
  const title = pick(["Deploy to production", "Restart the workers", "Payments: refunds", "it's fine"]);
  parts.push(chance(0.15) ? { key: "title", lines: ["title: Restart the", "  workers"], after: "" } : scalar("title", simple(title)));
  parts.push(scalar("id", `rb-${seed % 1000}`));
  parts.push(scalar("type", chance(0.2) ? '"runbook"' : pick(["runbook", "guide", "service"])));
  parts.push(scalar("status", chance(0.2) ? '"canonical"' : pick(["canonical", "draft", "deprecated"])));
  parts.push(scalar("owner_team", "platform"));
  parts.push(scalar("last_verified", "2026-10-15"));
  parts.push(scalar("review_every", chance(0.2) ? '"90d"' : pick(["90d", "12w", "6m", "1y"])));
  switch (Math.floor(r() * 7)) {
    case 0:
      parts.push(scalar("description", simple("One sentence")));
      break;
    case 1:
      parts.push(scalar("description", quoted(text())));
      break;
    case 2: {
      // A block scalar's header may carry a comment, which stays on the key's line.
      const after = comment();
      parts.push({ key: "description", lines: [`description: >${after}`, "  folded one", "  folded two"], after });
      break;
    }
    case 3: {
      const after = comment();
      parts.push({ key: "description", lines: [`description: |-${after}`, "  literal one", "  literal two"], after });
      break;
    }
    case 4:
      parts.push({ key: "description", lines: ["description:"], after: "" });
      break;
    case 5:
      parts.push({ key: "description", lines: ["description: # none yet"], after: " # none yet" });
      break;
    default: // none
  }
  if (chance(0.5)) parts.push(chance(0.5) ? scalar("supersedes", "[rb-secret, rb-other]") : { key: "supersedes", lines: ["supersedes:", "  - rb-secret", "  - rb-other"], after: "" });
  if (chance(0.3)) parts.push(scalar("applies_to", "[service:payments]"));
  if (chance(0.3)) parts.push(scalar("sidebar_position", "3"));
  if (chance(0.4)) parts.push(scalar("source_of_truth", chance(0.5) ? quoted(pick(TRUTHS)) : "page"));
  // Shuffle, then put comment lines between some parts.
  for (let i = parts.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [parts[i], parts[j]] = [parts[j]!, parts[i]!];
  }
  for (let i = parts.length; i >= 0; i--) if (chance(0.15)) parts.splice(i, 0, { key: null, lines: [`# note ${i}`], after: "" });

  const BODY = ["# T", "", "---", "status: canonical", "title: T", "Step one.", "- item", "description: x"];
  const body = Array.from({ length: Math.floor(r() * 6) }, () => pick(BODY)).map((l) => l + eol).join("");
  const block = parts.flatMap((p) => p.lines).join(eol);

  const change: FieldChanges = {};
  for (const k of EDITABLE_FIELDS) {
    if (!chance(0.4)) continue;
    if (k === "title") change.title = text();
    if (k === "type") change.type = pick(["runbook", "adr", "service", "guide", "policy"]);
    if (k === "status") change.status = pick(["canonical", "draft", "deprecated"]);
    if (k === "review_every") change.review_every = `${1 + Math.floor(r() * 999)}${pick([...UNITS])}`;
    if (k === "description") change.description = chance(0.3) ? null : text();
    if (k === "source_of_truth") change.source_of_truth = chance(0.3) ? null : pick(TRUTHS);
  }
  if (!Object.keys(change).length) change.status = "deprecated";
  // An empty `description:` is null, which the schema refuses, so no page served has one. Here
  // the change fills it or removes it (the unit tests cover refusing any other change), which
  // must take its own line and leave a comment line after it.
  if (parts.some((p) => p.key === "description" && /^description:( #|$)/.test(p.lines[0]!)) && change.description === undefined) change.description = chance(0.5) ? null : text();
  // Only values propose_edit would take: one line, not blank.
  for (const k of ["title", "description"] as const) if (typeof change[k] === "string" && !isOneLine(change[k], 280)) change[k] = "Plain text";
  return { text: `---${eol}${block}${eol}---${eol}${body}`, body, eol, parts, change };
}

const core = (s: string) => parseYaml(s, { schema: "core" }) as Record<string, unknown>;

function check(c: Case): void {
  const out = setFields(c.text, c.change);
  const fm = (s: string) => s.slice(3 + c.eol.length, s.length - c.body.length - (3 + c.eol.length) - c.eol.length);
  // The body, and the fences around the frontmatter, byte for byte.
  expect(out.startsWith(`---${c.eol}`) && out.endsWith(`${c.eol}---${c.eol}${c.body}`)).toBe(true);
  const before = core(fm(c.text));
  const after = core(fm(out));

  // Each field reads as given, under the core schema and YAML 1.1; every other one as before.
  const changed = new Set<string>();
  for (const [k, want] of Object.entries(c.change)) {
    if (want === null) {
      expect(after[k]).toBeUndefined();
      if (Object.hasOwn(before, k)) changed.add(k); // an empty one is removed too
    } else {
      expect(after[k]).toBe(want);
      expect((parseYaml(fm(out), { version: "1.1" }) as Record<string, unknown>)[k]).toBe(want);
      if (before[k] !== want) changed.add(k);
    }
  }
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) if (!(k in c.change)) expect(after[k]).toEqual(before[k]);

  // The lines: each part not changed, as it was and where it was; a changed one as one line
  // where it was, keeping what followed its value; a removed one gone; an added one last.
  const expected: string[] = [];
  const seen = new Set<string>();
  for (const p of c.parts) {
    if (!p.key || !changed.has(p.key)) expected.push(...p.lines);
    else if (c.change[p.key as keyof FieldChanges] !== null) expected.push(`<${p.key}>${p.after}`);
    if (p.key) seen.add(p.key);
  }
  for (const k of EDITABLE_FIELDS) if (changed.has(k) && !seen.has(k)) expected.push(`<${k}>`);
  const lines = fm(out).split(c.eol);
  // A line ending other than the block's own would show up as a "\n" or "\r" inside a line.
  for (const l of lines) expect(/[\r\n]/.test(l)).toBe(false);
  const shown = lines.map((l) => {
    const k = [...changed].find((f) => l.startsWith(`${f}: `));
    if (!k) return l;
    const after = c.parts.find((p) => p.key === k)?.after ?? "";
    expect(l.endsWith(after)).toBe(true);
    return `<${k}>${after}`;
  });
  expect(shown).toEqual(expected);

  // Setting the same fields again changes nothing.
  expect(setFields(out, c.change)).toBe(out);
}

describe("setFields, property", () => {
  // About 9 s here; CI runners can be 4-8x slower. 18 s of CPU alone at a load of 15, and past
  // 120 s with two suites at once and other work on the machine (2026-12-02): its time isn't
  // what it checks.
  it("sets exactly the fields given, and keeps every other line as it was (20,000 cases)", { timeout: 300_000 }, () => {
    const r = rng(20261127);
    for (let i = 0; i < 20_000; i++) {
      const c = generate(r, i);
      try {
        check(c);
      } catch (err) {
        throw new Error(`case ${i}: ${JSON.stringify({ text: c.text, change: c.change })}\n${(err as Error).message}`);
      }
    }
  });
});
