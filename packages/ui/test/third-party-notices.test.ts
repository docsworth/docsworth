// @vitest-environment node
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workerLicenses } from "../scripts/worker-licenses.mjs";

// The script the web app's and the extension's builds end with, run as they run it, on license
// data in the shape Vite's `build.license` leaves: one JSON per build, `{ name, version,
// identifier, text }[]`. The real builds' notices are checked where they ship: the CLI's
// tarball (test/package.test.ts) and the extension's dist (chrome.e2e.test.ts).

const SCRIPT = fileURLToPath(new URL("../scripts/third-party-notices.mjs", import.meta.url));
const TERMS = "TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION";
const mit = (who: string) => `MIT License\n\nCopyright (c) ${who}\n\nPermission is hereby granted, free of charge…\n`;
const pkg = (name: string, version: string, identifier?: string, text?: string) => ({ name, version, identifier, text });

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "docsworth-notices-"));
  dirs.push(d);
  return d;
};

/** Runs the script on a dist holding these builds' license data (and, if given, notices already there, and these files). */
function run(builds: Record<string, unknown[]>, existing?: string, script = SCRIPT, files: Record<string, string> = {}) {
  const dist = temp();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dist, path, ".."), { recursive: true });
    writeFileSync(join(dist, path), text);
  }
  if (Object.keys(builds).length) mkdirSync(join(dist, ".vite"));
  for (const [name, packages] of Object.entries(builds)) writeFileSync(join(dist, ".vite", `license-${name}.json`), JSON.stringify(packages));
  const out = join(dist, "THIRD-PARTY-NOTICES.txt");
  if (existing !== undefined) writeFileSync(out, existing);
  const r = spawnSync(process.execPath, [script, dist], { encoding: "utf8" });
  return { dist, status: r.status, stderr: r.stderr.trim(), notices: existsSync(out) ? readFileSync(out, "utf8") : null };
}
const headings = (notices: string | null) => [...(notices ?? "").matchAll(/^={80}\n(.+)\n={80}$/gm)].map((m) => m[1]);

describe("third-party-notices.mjs", () => {
  it("writes each build's packages into one file, once each, and leaves none of the data", () => {
    const r = run({
      pages: [pkg("preact", "11.2.0", "MIT", mit("Jason Miller")), pkg("@codemirror/view", "6.44.2", "MIT", mit("Marijn Haverbeke"))],
      capture: [pkg("preact", "11.2.0", "MIT", mit("Jason Miller")), pkg("d3-force", "3.0.1", "ISC", "Copyright 2010-2021 Mike Bostock\n\nPermission to use…")],
      gmail: [],
    });
    expect([r.status, r.stderr]).toEqual([0, ""]);
    expect(headings(r.notices)).toEqual(["@codemirror/view 6.44.2 (MIT)", "d3-force 3.0.1 (ISC)", "preact 11.2.0 (MIT)"]);
    expect(r.notices).toContain("Copyright (c) Jason Miller");
    expect(r.notices).toContain("Copyright 2010-2021 Mike Bostock");
    expect(existsSync(join(r.dist, ".vite"))).toBe(false);
  });

  const header = "Copyright (c) 2010 Arc90 Inc\n\nLicensed under the Apache License, Version 2.0 (the \"License\");";

  it("adds the Apache License's text once, for packages that ship only its header", () => {
    // One declares Apache-2.0; the other only says so in its text.
    const r = run({ pages: [pkg("@mozilla/readability", "0.6.0", "Apache-2.0", header), pkg("loose", "1.0.0", "SEE LICENSE IN LICENSE", header)] });
    expect([r.status, r.stderr]).toEqual([0, ""]);
    expect(headings(r.notices)).toEqual(["@mozilla/readability 0.6.0 (Apache-2.0)", "loose 1.0.0 (SEE LICENSE IN LICENSE)", "The Apache License 2.0, which @mozilla/readability and loose names"]);
    expect(r.notices!.split(TERMS)).toHaveLength(2);
    // A package that ships the whole license needs nothing added.
    const whole = run({ pages: [pkg("full", "1.0.0", "Apache-2.0", `Apache License\nVersion 2.0, January 2004\n\n${TERMS}\n…`)] });
    expect(headings(whole.notices)).toEqual(["full 1.0.0 (Apache-2.0)"]);
  });

  it("adds the notice of code copied in, when a bundled file holds its marker", () => {
    const withBox = run({ pages: [pkg("preact", "11.2.0", "MIT", mit("Jason Miller"))] }, undefined, SCRIPT, { "assets/index.js": 'x="<div class=\\"dw-admonition-heading\\">"' });
    expect([withBox.status, withBox.stderr]).toEqual([0, ""]);
    expect(headings(withBox.notices)).toEqual(["docusaurus 3.10.2 (MIT)", "preact 11.2.0 (MIT)"]);
    expect(withBox.notices).toContain("Copyright (c) Facebook, Inc. and its affiliates.");
    const without = run({ pages: [pkg("preact", "11.2.0", "MIT", mit("Jason Miller"))] }, undefined, SCRIPT, { "assets/index.js": "x=1" });
    expect(headings(without.notices)).toEqual(["preact 11.2.0 (MIT)"]);
  });

  it("adds Octicons' notice when a bundled stylesheet holds the admonition icons, and only then", () => {
    // The icons' rule as the minified CSS writes it; the markup alone (the heading, and the icon's
    // class, which isn't the custom property) brings Docusaurus's notice but not GitHub's.
    const icon = `.dw-admonition-tip .dw-admonition-icon{--dw-admonition-icon:url("data:image/svg+xml,%3Csvg%3E%3C/svg%3E")}`;
    const both = run({ pages: [] }, undefined, SCRIPT, { "assets/index.css": icon, "assets/index.js": 'x="dw-admonition-heading"' });
    expect([both.status, both.stderr]).toEqual([0, ""]);
    expect(headings(both.notices)).toEqual(["@primer/octicons 9.6.0 (MIT)", "docusaurus 3.10.2 (MIT)"]);
    expect(both.notices).toContain("Copyright (c) 2020 GitHub Inc.");
    expect(both.notices).toContain("info (for a note), light-bulb (tip), issue-opened (info), alert (warning) and flame (danger)");
    const markup = run({ pages: [] }, undefined, SCRIPT, { "assets/index.js": 'x="<span class=\\"dw-admonition-icon\\"></span><div class=\\"dw-admonition-heading\\">"' });
    expect(headings(markup.notices)).toEqual(["docusaurus 3.10.2 (MIT)"]);
  });

  it("refuses to append a repository LICENSE that isn't the Apache License", () => {
    // The script as it is, two directories below a LICENSE that isn't Apache's, as packages/ui/scripts is.
    const repo = temp();
    mkdirSync(join(repo, "packages/ui/scripts"), { recursive: true });
    copyFileSync(SCRIPT, join(repo, "packages/ui/scripts/third-party-notices.mjs"));
    writeFileSync(join(repo, "LICENSE"), mit("Someone Else"));
    const r = run({ pages: [pkg("@mozilla/readability", "0.6.0", "Apache-2.0", header)] }, undefined, join(repo, "packages/ui/scripts/third-party-notices.mjs"));
    expect([r.status, r.stderr, r.notices]).toEqual([1, "third-party-notices: the repository's LICENSE isn't the Apache License 2.0 text", null]);
  });

  it("refuses a bundled package with no license file, or none declared", () => {
    const noFile = run({ pages: [pkg("preact", "11.2.0", "MIT", mit("Jason Miller")), pkg("bare", "1.0.0", "MIT")] });
    expect([noFile.status, noFile.stderr, noFile.notices]).toEqual([1, "third-party-notices: bare 1.0.0 ships no license file, so its notice can't go with the bundle", null]);
    const undeclared = run({ pages: [pkg("vague", "1.0.0", undefined, "All rights reserved.")] });
    expect([undeclared.status, undeclared.stderr, undeclared.notices]).toEqual([1, "third-party-notices: vague 1.0.0 declares no license: check its terms by hand before it ships", null]);
  });

  it("refuses a dist with no license data, and one that already holds notices", () => {
    const usage = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
    expect([usage.status, usage.stderr.trim()]).toEqual([1, "third-party-notices: usage: node third-party-notices.mjs <dist>"]);
    const none = run({});
    expect([none.status, none.stderr]).toEqual([1, `third-party-notices: no license data in ${join(none.dist, ".vite")}: set build.license to { fileName: ".vite/license-<build>.json" } in each Vite config`]);
    const copied = run({ pages: [pkg("preact", "11.2.0", "MIT", mit("Jason Miller"))] }, "Hand-written notices\n");
    const out = join(copied.dist, "THIRD-PARTY-NOTICES.txt");
    expect([copied.status, copied.stderr, copied.notices]).toEqual([1, `third-party-notices: ${out} exists before this script wrote it (copied from public/?): add hand-written notices to third-party-notices.mjs instead`, "Hand-written notices\n"]);
  });
});

describe("worker-licenses.mjs", () => {
  // The two plugins as Vite calls them; the real build's result is checked in the CLI's tarball.
  const collect = (moduleIds: string[]) => {
    const { worker, page } = workerLicenses(".vite/license-worker.json");
    const error = vi.fn((m: string) => { throw new Error(m); });
    worker.generateBundle.call({ error }, {}, { "a.js": { moduleIds }, "a.css": {} });
    const emitFile = vi.fn();
    page.generateBundle.call({ emitFile });
    const { source, ...file } = emitFile.mock.calls[0]![0] as { source: string };
    expect(file).toEqual({ type: "asset", fileName: ".vite/license-worker.json" });
    return JSON.parse(source) as { name: string; version: string; identifier?: string; text?: string }[];
  };
  const install = (path: string, manifest: object, files: Record<string, string> = {}) => {
    const dir = join(temp(), "node_modules", path);
    mkdirSync(join(dir, "dist"), { recursive: true });
    for (const [name, text] of Object.entries({ "package.json": JSON.stringify(manifest), ...files })) writeFileSync(join(dir, name), text);
    return dir;
  };

  it("leaves each package a worker bundles once, with its license and the notices it carries for others", () => {
    const dir = install("@x/a", { name: "@x/a", version: "1.0.0", license: "MIT" }, { LICENSE: mit("A"), THIRD_PARTY_NOTICES: "Copyright B\n", "README.md": "no" });
    writeFileSync(join(dir, "dist", "package.json"), '{ "type": "module" }'); // no package of its own
    const own = fileURLToPath(new URL("../src/diagram-worker.ts", import.meta.url));
    expect(collect([join(dir, "dist", "one.js"), `${join(dir, "dist", "two.js")}?worker`, "\0rolldown/runtime.js", own])).toEqual([
      { name: "@x/a", version: "1.0.0", identifier: "MIT", text: `${mit("A").trim()}\n\nCopyright B` },
    ]);
  });

  it("leaves out no package that says nothing of its license, so the notices refuse it", () => {
    const [p] = collect([join(install("b", { name: "b", version: "2.0.0" }), "dist", "b.js")]);
    expect(p).toEqual({ name: "b", version: "2.0.0" });
    expect(run({ worker: [p] }).stderr).toContain("b 2.0.0 declares no license");
  });
});
