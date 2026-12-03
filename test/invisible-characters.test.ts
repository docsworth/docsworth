import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// A character nobody can see, written as itself in a file, shows in a diff as nothing or as a
// space. A review can't tell a no-break space from a space, or see a zero-width one at all, and
// an editor may strip or normalize it, so a test quietly tests something else. Five times by
// 2026-12-01 an agent meant to write an escape and wrote the character itself: a line and a
// paragraph separator, a no-break space, then three times in this comment, each found by this
// test. So no tracked file holds one: write it as an escape (`\u00a0`), in markdown
// prose as `&#xA0;`.

/**
 * Unicode's format characters, separators other than the space, controls other than tab and a
 * line's end, noncharacters, the braille blank (which shows as a space), and what Unicode says to
 * show as nothing: a variation selector (an emoji's too), or a Hangul filler, which is a letter,
 * so it can name a variable nobody sees.
 */
const INVISIBLE = /[\p{Cf}\p{Zs}\p{Zl}\p{Zp}\p{Cc}\p{Noncharacter_Code_Point}\p{Default_Ignorable_Code_Point}\u{2800}]/gu;
const SHOWN = new Set([" ", "\t"]);
const hex = (c: string) => c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");

/**
 * Each invisible character in a file, as `name:line U+XXXX`, or that it isn't UTF-8. Only a binary
 * file is passed over for that, and binary is what `git diff` calls it: a NUL in the first 8000
 * bytes. (`git ls-files --eol` calls a text file binary for one lone carriage return.)
 */
function invisibleIn(path: string, name = path): string[] {
  const bytes = readFileSync(path);
  let text: string;
  try {
    // ignoreBOM, or the decoder takes a byte-order mark that starts the file away unseen.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (e) {
    if (e instanceof TypeError) return bytes.subarray(0, 8000).includes(0) ? [] : [`${name}: not UTF-8`];
    throw e;
  }
  const lines = text.split("\n");
  // A CR before a line feed shows as the line's end only in a file whose every line ends so (one
  // checked out CRLF): beside LF lines, a template literal reads it as LF, as it does a lone CR.
  const crlf = lines.length > 1 && lines.slice(0, -1).every((line) => line.endsWith("\r"));
  return lines.flatMap((line, i) => {
    const body = crlf && line.endsWith("\r") ? line.slice(0, -1) : line;
    return [...body.matchAll(INVISIBLE)].filter(([c]) => !SHOWN.has(c)).map(([c]) => `${name}:${i + 1} U+${hex(c)}`);
  });
}

/** The files git tracks in `dir`, not a link or a submodule. */
function tracked(dir: string, env = process.env): string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: dir, env, encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\0")
    .filter((path) => path && lstatSync(join(dir, path), { throwIfNoEntry: false })?.isFile());
}

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
});
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "docsworth-invisible-"));
  dirs.push(dir);
  return dir;
};
/** An environment with nothing of the repository running the tests (a hook's GIT_DIR, say), nor of its owner's config. */
const isolated = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
});

describe("no tracked file holds an invisible character as itself", () => {
  it("finds each kind in a file, and not what shows", () => {
    const dir = fresh();
    // Built from code points, so this file holds none of them.
    const hidden = [
      0xa0, 0xad, 0x0, 0xb, 0xc, 0xd, 0x85, 0x200b, 0x200d, 0x2028, 0x2029, 0x202e, 0x2066, 0x2060, 0x3000, 0xfeff, 0xfff9, 0xe0001,
      0x3164, 0x115f, 0x34f, 0xfe0f, 0xe0100, 0xfffe, 0xfdd0, 0x2800,
    ];
    const shown = String.fromCodePoint(0xd7, 0x2192, 0x2013, 0xe9, 0x4e2d, 0x1f600, 0x2764, 0x2801);
    const text = hidden.map((c) => `a${String.fromCodePoint(c)}b\n`).join("") + `${shown} \t.\n`;
    writeFileSync(join(dir, "page.md"), text);
    expect(invisibleIn(join(dir, "page.md"), "page.md")).toEqual(
      hidden.map((c, i) => `page.md:${i + 1} U+${c.toString(16).toUpperCase().padStart(4, "0")}`),
    );
    writeFileSync(join(dir, "bom.md"), `${String.fromCodePoint(0xfeff)}# x\n`);
    expect(invisibleIn(join(dir, "bom.md"), "bom.md")).toEqual(["bom.md:1 U+FEFF"]);
    // Every line CRLF (LICENSE is): the CRs are the lines' ends. One CRLF among LF lines isn't.
    writeFileSync(join(dir, "crlf.md"), "a\r\n\tb\r\nend\r\n");
    expect(invisibleIn(join(dir, "crlf.md"), "crlf.md")).toEqual([]);
    writeFileSync(join(dir, "mixed.ts"), "const s = `a\r\nb`;\nend\n");
    expect(invisibleIn(join(dir, "mixed.ts"), "mixed.ts")).toEqual(["mixed.ts:1 U+000D"]);
    expect(() => invisibleIn(join(dir, "gone.md"))).toThrow(/ENOENT/);
  });

  it("reads each tracked file but a binary one that isn't UTF-8: a NUL in its first 8000 bytes, as git diff reads it", () => {
    const dir = fresh();
    const write = (files: Record<string, Buffer>) => Object.entries(files).forEach(([f, data]) => writeFileSync(join(dir, f), data));
    write({
      "page.md": Buffer.from("# x\n"),
      // `git ls-files --eol` calls these two binary, for a lone CR and a NUL: they're read all the same.
      "cr.ts": Buffer.from("const s = `a\rb`;\n"),
      "nul.md": Buffer.from([0x61, 0x0, 0x62, 0x0a]),
      // Not UTF-8, and no NUL to say they're binary: a lone CR doesn't.
      "latin1.md": Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]),
      "cr-latin1.ts": Buffer.from([0x61, 0x0d, 0x62, 0xe9, 0x0a]),
      // Not UTF-8, with a NUL at byte 7999, the last git diff looks at, and at byte 8000, past it.
      "edge-nul.bin": Buffer.concat([Buffer.from([0xe9]), Buffer.alloc(7998, 0x61), Buffer.from([0x0])]),
      "late-nul.md": Buffer.concat([Buffer.from([0xe9]), Buffer.alloc(7999, 0x61), Buffer.from([0x0])]),
      "icon.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x0, 0x0]),
    });
    symlinkSync("page.md", join(dir, "link.md"));
    // Run as a git hook runs it, with GIT_DIR naming another repository, whose index stays as it was.
    const outer = fresh();
    execFileSync("git", ["init", "-q"], { cwd: outer, env: isolated() });
    vi.stubEnv("GIT_DIR", join(outer, ".git"));
    const env = isolated();
    execFileSync("git", ["init", "-q"], { cwd: dir, env });
    execFileSync("git", ["add", "-A"], { cwd: dir, env });
    const files = tracked(dir, env);
    expect(files).toEqual(["cr-latin1.ts", "cr.ts", "edge-nul.bin", "icon.png", "late-nul.md", "latin1.md", "nul.md", "page.md"]);
    expect(files.flatMap((f) => invisibleIn(join(dir, f), f))).toEqual([
      "cr-latin1.ts: not UTF-8",
      "cr.ts:1 U+000D",
      "late-nul.md: not UTF-8",
      "latin1.md: not UTF-8",
      "nul.md:1 U+0000",
    ]);
    expect(execFileSync("git", ["ls-files"], { cwd: outer, env, encoding: "utf8" })).toBe("");
  });

  it("in any tracked file: each is written as an escape", () => {
    const files = tracked(".");
    // The list is the repository's, not an empty one that would pass anything.
    expect(files).toEqual(expect.arrayContaining(["LICENSE", "package.json", "src/core/adopt.ts"]));
    expect(files.flatMap((f) => invisibleIn(f))).toEqual([]);
  });
});
