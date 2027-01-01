import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { inRange, launcherPackage, PIN_FILE, type ReleaseState, releaseProblems, tarballProblems } from "../scripts/release-guard.js";

// The release workflow publishes only what passes this: the tag, every version and the
// published package name agree, and the name is ours.
// Package specs are built from their parts: test/package-name.test.ts reads every tracked
// file for a fetch of a name we don't own (or ours, before it's published), and these are
// the guard's refusal cases, not instructions.
const spec = (name: string, range: string) => [name, range].join("@");
const MCP = "io.github.docsworth/docsworth";
const listing = (version = "0.2.0", identifier = "@docsworth/cli", name = MCP) => ({ name, version, packages: [{ registryType: "npm", identifier, version }] });
const ok: ReleaseState = { tag: "v0.2.0", name: "@docsworth/cli", version: "0.2.0", codeVersion: "0.2.0", pluginVersion: "0.2.0", published: spec("@docsworth/cli", "^0.2"), launcher: spec("@docsworth/cli", "0.2.0"), notes: true, mcpName: MCP, server: listing() };

describe("release guard", () => {
  it("lets a consistent release through", () => {
    expect(releaseProblems(ok)).toEqual([]);
  });

  it.each([
    ["a tag that isn't the package version", { tag: "v0.2.1" }, /^the tag v0.2.1 isn't v0.2.0/],
    ["code behind the package", { codeVersion: "0.1.0" }, /^PACKAGE_VERSION \(0.1.0\)/],
    ["a plugin behind the package", { pluginVersion: "0.1.0" }, /^the plugin's version/],
    ["a name another publisher owns", { name: "agent-kb", published: spec("agent-kb", "0.2.0") }, /^package.json names agent-kb, not @docsworth\/cli, the package we publish$/m],
    ["the bare name, which nobody owns", { name: "docsworth", published: spec("docsworth", "^0.2") }, /^package.json names docsworth, not @docsworth\/cli/m],
    // Not a deny-list: a name that isn't the package is refused however it agrees with itself.
    ["any other name, consistently", { name: "@acme/other", published: spec("@acme/other", "^0.2") }, /^package.json names @acme\/other, not @docsworth\/cli/m],
    ["no published package yet", { published: null }, /^PUBLISHED_PACKAGE is null/],
    ["a published package that names something else", { published: spec("@docsworth/other", "^0.2") }, /names @docsworth\/other, but package.json is @docsworth\/cli/],
    ["a version outside the published range", { published: spec("@docsworth/cli", "^0.3") }, /isn't in PUBLISHED_PACKAGE's range \^0.3/],
    ["no release notes", { notes: false }, /no release notes at docs\/release-notes\/v0.2.0.md/],
    // The plugin launcher runs exactly this release: Anthropic's directory refuses a range.
    ["a launcher that runs a range", { launcher: spec("@docsworth/cli", "^0.2") }, /^the plugin launcher runs @docsworth\/cli@\^0.2, not exactly @docsworth\/cli@0.2.0$/m],
    ["a launcher behind the package", { launcher: spec("@docsworth/cli", "0.1.0") }, /^the plugin launcher runs @docsworth\/cli@0.1.0, not exactly @docsworth\/cli@0.2.0$/m],
    ["a launcher that runs another package", { launcher: spec("@docsworth/other", "0.2.0") }, /^the plugin launcher runs @docsworth\/other@0.2.0, not exactly @docsworth\/cli@0.2.0$/m],
    ["a launcher with no PLUGIN_PACKAGE", { launcher: null }, /^the plugin \(plugin\/scripts\/docsworth-cli.mjs\) declares no PLUGIN_PACKAGE$/m],
    ["a prerelease", { tag: "v0.2.0-beta.1", version: "0.2.0-beta.1", codeVersion: "0.2.0-beta.1", pluginVersion: "0.2.0-beta.1", server: listing("0.2.0-beta.1") }, /isn't a plain major.minor.patch version/],
    // The MCP registry listing (server.json): the registry checks that the npm package's
    // mcpName is the listing's name, and installs the version the listing names.
    ["no MCP registry listing", { server: null }, /^there's no server.json, the MCP registry listing$/m],
    ["no mcpName in package.json", { mcpName: undefined }, /^package.json has no mcpName; the MCP registry needs it to be server.json's name, io.github.docsworth\/docsworth$/m],
    ["a listing named apart from mcpName", { server: listing("0.2.0", "@docsworth/cli", "io.github.docsworth/other") }, /^server.json names io.github.docsworth\/other, but package.json's mcpName is io.github.docsworth\/docsworth$/m],
    ["a listing behind the package", { server: { ...listing(), version: "0.1.0" } }, /^server.json's version \(0.1.0\) isn't package.json's 0.2.0$/m],
    ["a listing whose package is behind", { server: { ...listing(), packages: [{ registryType: "npm", identifier: "@docsworth/cli", version: "0.1.0" }] } }, /^server.json installs @docsworth\/cli 0.1.0, not package.json's 0.2.0$/m],
    ["a listing of another package", { server: listing("0.2.0", "@acme/other") }, /^server.json lists no npm package @docsworth\/cli$/m],
  ] as const)("refuses %s", (_what, change, message) => {
    expect(releaseProblems({ ...ok, ...change }).join("\n")).toMatch(message);
  });

  it("reads the launcher's package from its one declaration, and nothing else", () => {
    const pin = spec("@docsworth/cli", "1.2.3");
    expect(launcherPackage(`// runs it\nconst PLUGIN_PACKAGE = "${pin}";\n`)).toBe(pin);
    // Gone, renamed, or not a plain string: no package, so the guard refuses.
    for (const source of ["", `const PUBLISHED_PACKAGE = "${pin}";`, `const PLUGIN_PACKAGE = \`${pin}\`;`, `const PLUGIN_PACKAGE = "${pin}"; // and more`, `const PLUGIN_PACKAGE = "${pin}";\nconst PLUGIN_PACKAGE = "${pin}";`])
      expect(launcherPackage(source), source).toBeNull();
  });

  it("checks the packed tarball's own manifest", () => {
    expect(tarballProblems({ name: "@docsworth/cli", version: "0.2.0", mcpName: MCP }, "@docsworth/cli", "0.2.0", MCP)).toEqual([]);
    expect(tarballProblems({ name: "agent-kb", version: "0.2.1" }, "@docsworth/cli", "0.2.0", MCP)).toEqual([
      "the tarball's package.json names agent-kb, not @docsworth/cli",
      "the tarball's version is 0.2.1, not 0.2.0",
      "the tarball's package.json has mcpName undefined, not io.github.docsworth/docsworth, so the MCP registry would refuse the listing",
    ]);
  });

  // The listing as this repository has it: what the registry's schema limits, and every
  // variable it declares is one the server reads.
  it("the repository's own listing agrees with package.json and with the code", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { name: string; version: string; mcpName?: string };
    const server = JSON.parse(readFileSync("server.json", "utf8")) as {
      name: string;
      description: string;
      version: string;
      packages: { registryType: string; identifier: string; version: string; transport: { type: string }; packageArguments: { type: string; value: string }[]; environmentVariables: { name: string }[] }[];
    };
    expect(releaseProblems({ ...ok, tag: `v${pkg.version}`, name: pkg.name, version: pkg.version, codeVersion: pkg.version, pluginVersion: pkg.version, published: spec(pkg.name, `^${pkg.version.split(".").slice(0, 2).join(".")}`), launcher: launcherPackage(readFileSync(PIN_FILE, "utf8")), mcpName: pkg.mcpName, server })).toEqual([]);
    expect(server.name).toMatch(/^io\.github\.docsworth\/[a-zA-Z0-9._-]+$/);
    expect(server.description.length).toBeLessThanOrEqual(100);
    const [npm] = server.packages;
    expect({ transport: npm!.transport, args: npm!.packageArguments }).toEqual({ transport: { type: "stdio" }, args: [{ type: "positional", value: "mcp" }] });
    const source = ["src/cli.ts", "src/core/identity.ts"].filter(existsSync).map((f) => readFileSync(f, "utf8")).join("\n");
    for (const { name } of npm!.environmentVariables) expect(source, name).toMatch(new RegExp(`env\\.${name}\\b`));
  });

  it.each([
    ["0.2.0", "^0.2", true],
    ["0.2.7", "^0.2", true],
    ["0.3.0", "^0.2", false],
    ["0.1.9", "^0.2", false],
    ["1.4.2", "^1.2", true],
    ["2.0.0", "^1.2", false],
    ["1.4.5", "~1.4", true],
    ["1.5.0", "~1.4", false],
    ["1.2.3", "1.2.3", true],
    ["1.2.4", "1.2.3", false],
    ["0.2.9", "0.2.x", true],
    ["0.0.3", "^0.0.3", true],
    ["0.0.4", "^0.0.3", false],
  ] as const)("%s in %s: %s", (version, range, expected) => {
    expect(inRange(version, range)).toBe(expected);
  });
});

describe("release workflow", () => {
  type Step = { name?: string; run?: string; uses?: string; env?: Record<string, string>; id?: string; with?: Record<string, unknown> };
  type Job = { permissions: Record<string, string>; environment?: string; needs?: string | string[]; steps: Step[] };
  const wf = parseYaml(readFileSync(".github/workflows/release.yml", "utf8")) as {
    on: { push: { tags: string[] } };
    permissions: Record<string, string>;
    jobs: { verify: Job; test: Job & { strategy: { matrix: { suite: string[] } } }; publish: Job };
  };
  const { verify, test: suites, publish } = wf.jobs;
  const at = (job: Job, re: RegExp) => job.steps.findIndex((s) => re.test(s.run ?? ""));

  it("runs only on a version tag; verifying and testing read, and only publishing writes, from the release environment", () => {
    expect(wf.on).toEqual({ push: { tags: ["v*.*.*"] } });
    expect(wf.permissions).toEqual({ contents: "read" });
    for (const job of [verify, suites]) {
      expect(job.permissions).toEqual({ contents: "read" });
      expect(job.environment).toBeUndefined();
    }
    expect(publish.needs).toEqual(["verify", "test"]);
    expect(publish.environment).toBe("release");
    expect(publish.permissions).toEqual({ contents: "write", "id-token": "write" });
  });

  it("verifies first: the guard, one tarball with its manifest checked, a clean install; then the suites", () => {
    const guard = at(verify, /scripts\/release-guard\.ts "\$GITHUB_REF_NAME"$/);
    const pack = verify.steps.findIndex((s) => s.id === "pack");
    const smoke = at(verify, /scripts\/smoke-install\.ts "\$TARBALL"/);
    expect(guard).toBe(at(verify, /^npm ci$/) + 1); // right after npm ci
    expect([guard < pack, pack < smoke]).toEqual([true, true]);
    expect(verify.steps[pack]!.run).toMatch(/\[ "\$count" -eq 1 \]/);
    expect(verify.steps[pack]!.run).toMatch(/release-guard\.ts "\$GITHUB_REF_NAME" --tarball "\$tarball"/);
    // The suites' `npm ci` runs the tag's install scripts: only once verify has refused a tag
    // that isn't ours. (Which suites, and that each runs whole: test/ci-workflow.test.ts.)
    expect(suites.needs).toBe("verify");
    expect(suites.steps.filter((s) => s.run).map((s) => s.run)).toEqual(["npm ci", "npm run ${{ matrix.suite }}"]);
    expect((suites.steps[0] as { with?: Record<string, unknown> }).with?.["fetch-depth"]).toBe(0);
  });

  // npm trusted publishing: npm takes the sign-in from GitHub, for this workflow in this
  // environment, so there's no token to keep or to copy. npm 10 can't do it, and npm 11 says
  // why it was refused only in its verbose log.
  it("signs in to npm through GitHub's OIDC: no stored token, a Node whose npm can, and a log that says why not", () => {
    expect(publish.permissions["id-token"]).toBe("write");
    expect(publish.environment).toBe("release");
    const text = JSON.stringify(wf);
    expect(text).not.toMatch(/\bsecrets\s*[.[]/);
    expect(text).not.toMatch(/NODE_AUTH_TOKEN|_authToken|NPM_TOKEN/);
    const node = publish.steps.find((s) => s.uses?.startsWith("actions/setup-node@"))!.with!;
    // An exact version, as this job holds the release rights. 24.5.0 is the first to bring npm 11.5.1.
    expect(node["node-version"]).toMatch(/^24\.\d+\.\d+$/);
    expect(Number(String(node["node-version"]).split(".")[1])).toBeGreaterThanOrEqual(5);
    // It writes an .npmrc that names a token.
    expect(node).not.toHaveProperty("registry-url");
    const line = publish.steps[at(publish, /npm publish "\$tarball"/)]!.run!.split("\n").find((l) => l.includes("npm publish"))!;
    expect(line).toMatch(/ --registry https:\/\/registry\.npmjs\.org\/ .*--loglevel verbose$/);
  });

  it("publishes only that tarball, and runs no install or project code with the release rights", () => {
    const runs = publish.steps.map((s) => s.run ?? "").join("\n");
    expect(runs).not.toMatch(/npm (ci|install|run)|npx|tsx/);
    const check = at(publish, /\[ -f "\$TARBALL" \]/);
    const npm = at(publish, /npm publish "\$tarball"/);
    expect(check).toBeGreaterThanOrEqual(0);
    expect(check).toBeLessThan(npm);
    expect(publish.steps[npm]!.run).toContain('npm publish "$tarball" --ignore-scripts --provenance --access public');
    // Review of PR 12: npm reads a project's .npmrc, which could send its sign-in elsewhere.
    const steps = publish.steps[npm]!.run!.split("\n");
    const refuse = steps.findIndex((l) => l.startsWith("[ ! -e .npmrc ] ||"));
    const away = steps.indexOf('cd "$RUNNER_TEMP"');
    const firstNpm = steps.findIndex((l) => /\bnpm (view|publish)\b/.test(l));
    expect([refuse === 0, refuse < away, away < firstNpm]).toEqual([true, true, true]);
    // The re-check wants the exact name in the tag's package.json, not just "not theirs".
    expect(publish.steps[check]!.run).toMatch(/m\.name !== repo\.name/);
    expect(publish.steps[check]!.run).toContain('if (m.name !== "@docsworth/cli") fail(');
    expect(publish.steps[npm]!.env!.TARBALL).toBe("${{ needs.verify.outputs.tarball }}");
  });

  // Review of PR 12: `npm ci` ran the tag's install scripts before anything refused it, and
  // a tag on a branch picked the code that ran.
  it("refuses a tag before installing anything: not a release, not package.json's version, not ours, no notes, not on main", () => {
    const pre = verify.steps.findIndex((s) => /Before installing anything/.test(s.name ?? ""));
    expect(pre).toBeGreaterThanOrEqual(0);
    expect(pre).toBeLessThan(at(verify, /^npm ci$/));
    expect(verify.steps.slice(0, pre).every((s) => !s.run)).toBe(true);
    expect((verify.steps[0] as { with?: Record<string, unknown> }).with?.["fetch-depth"]).toBe(0);
    const run = verify.steps[pre]!.run!;
    expect(run.split("\n")[0]).toBe('git merge-base --is-ancestor "$GITHUB_SHA" origin/main || { echo "$GITHUB_REF_NAME isn\'t on main"; exit 1; }');
    // Run as the workflow runs it, but for the git line, in a copy of the repo's root files.
    const node = run.split("\n").slice(1).join("\n");
    const check = (tag: string, version: string, name = "@docsworth/cli", notes = true) => {
      const dir = mkdtempSync(join(tmpdir(), "docsworth-release-"));
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }));
      mkdirSync(join(dir, "docs/release-notes"), { recursive: true });
      if (notes) writeFileSync(join(dir, `docs/release-notes/${tag}.md`), "# notes\n");
      const r = spawnSync("bash", ["-c", node], { cwd: dir, env: { PATH: process.env.PATH ?? "", GITHUB_REF_NAME: tag }, encoding: "utf8" });
      rmSync(dir, { recursive: true, force: true });
      return r.status === 0 ? "ok" : r.stderr.trim();
    };
    expect(check("v0.2.0", "0.2.0")).toBe("ok");
    expect(check("v0.2.0", "0.1.0")).toBe("the tag v0.2.0 isn't v0.1.0, the version in package.json");
    expect(check("v1.0.0-rc.1", "1.0.0-rc.1")).toBe("v1.0.0-rc.1 isn't a release tag");
    for (const name of ["agent-kb", "docsworth", "@acme/other"]) expect(check("v0.2.0", "0.2.0", name)).toBe(`package.json names ${name}, not @docsworth/cli, the package we publish`);
    expect(check("v0.2.0", "0.2.0", "@docsworth/cli", false)).toBe("there are no release notes for v0.2.0");
  });

  // Review of PR 12, round 3: the clean install ran install scripts before the upload, and
  // the tarball's own publishConfig could move the publish.
  it("publishes the bytes verify checked, to npm, as latest", () => {
    const upload = verify.steps.findIndex((s) => /upload-artifact/.test(s.uses ?? ""));
    expect(upload).toBeLessThan(at(verify, /smoke-install/));
    expect(verify.steps.find((s) => s.id === "pack")!.run).toContain('echo "integrity=sha512-$(openssl dgst -sha512 -binary "$tarball" | base64 -w0)" >> "$GITHUB_OUTPUT"');
    const check = publish.steps[at(publish, /\[ -f "\$TARBALL" \]/)]!;
    expect(check.env!.INTEGRITY).toBe("${{ needs.verify.outputs.integrity }}");
    expect(check.run).toContain('[ "sha512-$(openssl dgst -sha512 -binary "$TARBALL" | base64 -w0)" = "$INTEGRITY" ] || { echo "$TARBALL isn\'t the bytes verify checked"; exit 1; }');
    expect(check.run).toContain('.filter((k) => !["access", "provenance"].includes(k));');
    expect(publish.steps[at(publish, /npm publish "\$tarball"/)]!.run).toContain("--registry https://registry.npmjs.org/ --tag latest");
  });

  it("can run again after a partial release: a tarball already on npm is checked, not published twice", () => {
    const run = publish.steps[at(publish, /npm publish "\$tarball"/)]!.run!;
    const view = run.indexOf('npm view "$spec" dist.integrity');
    expect(view).toBeGreaterThanOrEqual(0);
    expect(view).toBeLessThan(run.indexOf("npm publish"));
    // Published already: this tarball carries on, another is refused.
    const same = run.indexOf('elif [ "$theirs" = "$ours" ]; then');
    const other = run.indexOf('echo "$spec is on npm already, from a different tarball"; exit 1');
    expect([view < same, same < other, run.indexOf('echo "$spec is on npm already, from this tarball"') > same]).toEqual([true, true, true]);
    const release = publish.steps[at(publish, /gh release/)]!.run!;
    // Released already: its assets are replaced; otherwise it's created.
    const exists = release.indexOf('if gh release view "$GITHUB_REF_NAME"');
    const upload = release.indexOf('gh release upload "$GITHUB_REF_NAME" "$TARBALL" sbom.cdx.json --clobber');
    const create = release.indexOf('gh release create "$GITHUB_REF_NAME"');
    expect([exists === 0, exists < upload, upload < create]).toEqual([true, true, true]);
  });

  // The MCP registry listing: the publish job's last two steps, each run under bash as
  // Actions runs it (`bash -e`), with stubs for curl, sleep and mcp-publisher. What a stub
  // can't show (GitHub's OIDC token, the registry's answers) a run in a scratch repo
  // showed, up to the sign-in, and the first release shows the rest.
  describe("the MCP registry listing", () => {
    const named = (re: RegExp) => publish.steps.find((s) => re.test(s.name ?? ""))!;
    const install = named(/^Install mcp-publisher, pinned and checked$/);
    const list = named(/^List the release on the MCP registry/);
    type Server = { name: string; version: string; packages: { registryType: string; version: string; packageArguments?: unknown[]; environmentVariables?: Record<string, unknown>[] }[] };
    const server = JSON.parse(readFileSync("server.json", "utf8")) as Server;
    const V = server.version;
    const npmOf = (s: Server) => s.packages.find((p) => p.registryType === "npm")!;
    const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const stub = (path: string, body: string) => {
      writeFileSync(path, `#!/bin/bash\n${body}\n`);
      chmodSync(path, 0o755);
    };
    const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : []);

    it("comes after npm and the GitHub release, with no secret and no git credential", () => {
      const last = publish.steps.length - 1;
      expect([publish.steps.indexOf(install), publish.steps.indexOf(list)]).toEqual([last - 1, last]);
      expect(at(publish, /gh release/)).toBe(last - 2);
      expect(at(publish, /npm publish "\$tarball"/)).toBeLessThan(last - 2);
      expect(publish.steps[0]!.with?.["persist-credentials"]).toBe(false);
      expect(JSON.stringify([install, list])).not.toMatch(/secrets\.|github\.token|GH_TOKEN|NODE_AUTH_TOKEN/);
      expect((publish as Job & { "timeout-minutes": number })["timeout-minutes"]).toBeGreaterThanOrEqual(20);
    });

    // Run the install step with a curl that serves `bytes`; `sha` stands in for the pin.
    const installWith = (bytes: Buffer, sha: string) => {
      const dir = mkdtempSync(join(tmpdir(), "docsworth-mcp-install-"));
      try {
        mkdirSync(join(dir, "bin"));
        mkdirSync(join(dir, "temp"));
        writeFileSync(join(dir, "download"), bytes);
        stub(join(dir, "bin/curl"), `out=; url=; while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift;; -*) ;; *) url=$1;; esac; shift; done\necho "$url" > "${dir}/url"\ncp "${dir}/download" "$out"`);
        const r = spawnSync("bash", ["-e", "-c", install.run!], {
          env: { PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`, RUNNER_TEMP: join(dir, "temp"), VERSION: install.env!.VERSION!, SHA256: sha },
          encoding: "utf8",
        });
        return { status: r.status, out: r.stdout + r.stderr, url: lines(join(dir, "url"))[0], unpacked: existsSync(join(dir, "temp/mcp-publisher/mcp-publisher")) };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("installs only the pinned mcp-publisher release, refused unless its sha256 matches before it's unpacked", () => {
      expect(install.env!.VERSION).toMatch(/^\d+\.\d+\.\d+$/);
      expect(install.env!.SHA256).toMatch(/^[0-9a-f]{64}$/);
      // A stand-in release archive, mcp-publisher at its root as goreleaser packs it.
      const src = mkdtempSync(join(tmpdir(), "docsworth-mcp-archive-"));
      stub(join(src, "mcp-publisher"), 'echo "mcp-publisher stand-in $*"');
      spawnSync("tar", ["-czf", join(src, "a.tar.gz"), "-C", src, "mcp-publisher"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
      const archive = readFileSync(join(src, "a.tar.gz"));
      rmSync(src, { recursive: true, force: true });

      const ok = installWith(archive, sha256(archive));
      expect(ok).toMatchObject({ status: 0, unpacked: true, url: `https://github.com/modelcontextprotocol/registry/releases/download/v${install.env!.VERSION}/mcp-publisher_linux_amd64.tar.gz` });
      expect(ok.out).toContain("mcp-publisher stand-in --version");
      // Other bytes than the pin's: refused, and nothing unpacked or run.
      for (const refused of [installWith(Buffer.concat([archive, Buffer.from("\n")]), sha256(archive)), installWith(archive, install.env!.SHA256!)]) {
        expect(refused.status).not.toBe(0);
        expect(refused.unpacked).toBe(false);
        expect(refused.out).not.toContain("stand-in");
      }
    });

    type Registry = {
      /** Publishes refused before one is taken (npm not serving the version yet). */
      refusals?: number;
      /** A refused publish the registry took anyway (its answer lost). */
      lost?: boolean;
      /** Listed already, before the step runs. */
      listed?: boolean;
      /** What the registry answers as its latest, once the version is listed: server.json as
       *  sent, after `edit`, and isLatest (true unless given). */
      latest?: { edit?: (s: Server) => void; isLatest?: boolean };
      /** server.json's fields, as the tag's commit has them. */
      server?: Record<string, unknown>;
    };
    // Run the listing step against a stand-in registry: curl answers for it, from what the
    // stand-in mcp-publisher has published.
    const listWith = (reg: Registry) => {
      const dir = mkdtempSync(join(tmpdir(), "docsworth-mcp-list-"));
      try {
        const bin = join(dir, "bin");
        const work = join(dir, "work");
        const state = join(dir, "state");
        for (const d of [bin, work, state, join(dir, "temp/mcp-publisher")]) mkdirSync(d, { recursive: true });
        writeFileSync(join(work, "server.json"), JSON.stringify({ ...server, ...reg.server }));
        const listing = structuredClone(server);
        reg.latest?.edit?.(listing);
        writeFileSync(join(state, "latest.json"), JSON.stringify({ server: listing, _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: reg.latest?.isLatest ?? true } } }));
        if (reg.listed) writeFileSync(join(state, "listed"), "");
        stub(join(dir, "temp/mcp-publisher/mcp-publisher"), [
          `echo "$*" >> "${state}/calls"`,
          `if [ "$1" = publish ]; then`,
          `  n=$(( $(cat "${state}/tries" 2> /dev/null || echo 0) + 1 )); echo "$n" > "${state}/tries"`,
          `  if [ "$n" -le ${reg.refusals ?? 0} ]; then ${reg.lost ? `touch "${state}/listed"; ` : ""}echo "NPM package '@docsworth/cli' exists, but version '${V}' was not found (status: 404)"; exit 1; fi`,
          `  touch "${state}/listed"`,
          `fi`,
        ].join("\n"));
        stub(join(bin, "sleep"), `echo "$1" >> "${state}/sleeps"`);
        stub(join(bin, "curl"), [
          `for a; do url=$a; done; echo "$url" >> "${state}/urls"`,
          `case "$url" in`,
          `  https://registry.modelcontextprotocol.io/v0.1/servers/io.github.docsworth%2Fdocsworth/versions/latest) [ -e "${state}/listed" ] && cat "${state}/latest.json" || exit 22 ;;`,
          `  https://registry.modelcontextprotocol.io/v0.1/servers/io.github.docsworth%2Fdocsworth/versions/${V}) [ -e "${state}/listed" ] || exit 22 ;;`,
          `  *) exit 6 ;;`,
          `esac`,
        ].join("\n"));
        const r = spawnSync("bash", ["-e", "-c", list.run!], {
          cwd: work,
          env: { PATH: `${bin}:${process.env.PATH ?? ""}`, RUNNER_TEMP: join(dir, "temp"), HOME: dir, GITHUB_REF_NAME: `v${V}` },
          encoding: "utf8",
        });
        const calls = lines(join(state, "calls"));
        return { status: r.status, out: r.stdout + r.stderr, calls, publishes: calls.filter((c) => c === "publish").length, sleeps: lines(join(state, "sleeps")).map(Number), urls: lines(join(state, "urls")) };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("signs in through GitHub's OIDC, validates and publishes, and reads the listing back as the latest", () => {
      const r = listWith({});
      expect(r.status).toBe(0);
      expect(r.calls).toEqual(["login github-oidc", "validate", "publish", "logout"]);
      expect(r.out).toContain(`the registry lists io.github.docsworth/docsworth ${V} as its latest`);
      expect(r.urls.at(-1)).toBe("https://registry.modelcontextprotocol.io/v0.1/servers/io.github.docsworth%2Fdocsworth/versions/latest");
    });

    it("retries while npm doesn't serve the version yet, signing in again each time, with a growing wait", () => {
      const r = listWith({ refusals: 3 });
      expect(r.status).toBe(0);
      const tryCalls = ["login github-oidc", "validate", "publish"];
      expect(r.calls).toEqual([...tryCalls, ...tryCalls, ...tryCalls, ...tryCalls, "logout"]);
      const waits = r.sleeps.slice(0, 4);
      expect(waits[0]).toBe(0);
      expect(waits.every((w, i) => i === 0 || w > waits[i - 1]!)).toBe(true);
    });

    it("fails when the budget runs out, never passes: a bounded backoff of five to ten minutes", () => {
      const r = listWith({ refusals: 1000 });
      expect(r.status).toBe(1);
      expect(r.out).toContain(`the registry didn't take ${V} in about nine minutes`);
      expect(r.publishes).toBeGreaterThanOrEqual(5);
      const total = r.sleeps.reduce((a, b) => a + b, 0);
      expect(r.sleeps).toHaveLength(r.publishes);
      expect([total >= 300, total <= 600]).toEqual([true, true]);
      expect(r.calls.at(-1)).toBe("logout");
      expect(r.urls.some((u) => u.endsWith("/versions/latest"))).toBe(false);
    });

    it("can run again: a version listed already isn't published, and a publish taken with its answer lost isn't retried", () => {
      const again = listWith({ listed: true });
      expect(again.status).toBe(0);
      expect(again.calls).toEqual(["logout"]);
      expect(again.out).toContain(`the registry lists ${V} already`);
      const lost = listWith({ refusals: 1, lost: true });
      expect(lost.status).toBe(0);
      expect(lost.publishes).toBe(1);
    });

    it("fails unless the read-back's latest is server.json as sent, with isLatest", () => {
      const unlike = (version: string, at: string) => `the registry has io.github.docsworth/docsworth ${version} as its latest, unlike server.json at ${at}`;
      const cases: [Registry["latest"], string][] = [
        [{ edit: (s) => void (s.version = "0.0.1") }, unlike("0.0.1", "server.version")],
        [{ edit: (s) => void (npmOf(s).version = "0.3.2") }, unlike(V, "server.packages[0].version")],
        // It would install this release, but not start its server: no `mcp` argument.
        [{ edit: (s) => void delete npmOf(s).packageArguments }, unlike(V, "server.packages[0].packageArguments")],
        [{ edit: (s) => void npmOf(s).packageArguments!.push({ type: "positional", value: "--other" }) }, unlike(V, "server.packages[0].packageArguments")],
        [{ edit: (s) => void (npmOf(s).environmentVariables![0]!.isRequired = false) }, unlike(V, "server.packages[0].environmentVariables[0].isRequired")],
        // Review of this change, round 3: fields the listing adds that change how it starts.
        [{ edit: (s) => void Object.assign(npmOf(s), { runtimeArguments: [{ type: "named", name: "--registry", value: "https://other-registry.example" }] }) }, unlike(V, "server.packages[0].runtimeArguments")],
        [{ edit: (s) => void (npmOf(s).environmentVariables![0]!.value = "/another/repository") }, unlike(V, "server.packages[0].environmentVariables[0].value")],
        [{ edit: (s) => void Object.assign(s, { websiteUrl: "https://example.com" }) }, unlike(V, "server.websiteUrl")],
        [{ isLatest: false }, `the registry lists ${V}, but not as its latest (isLatest: false)`],
      ];
      for (const [latest, message] of cases) {
        const r = listWith({ latest });
        expect(r.status).toBe(1);
        expect(r.out).toContain(message);
        expect(r.urls.filter((u) => u.endsWith("/versions/latest")).length).toBeGreaterThan(1); // read again before failing
      }
      // Review of this change: a listing of this version made some other way isn't published
      // over (the registry keeps a version), and isn't passed.
      const other = listWith({ listed: true, latest: { edit: (s) => void delete npmOf(s).packageArguments } });
      expect(other.status).toBe(1);
      expect(other.calls).toEqual(["logout"]);
    });

    it("reads back the tag's version on its own, whatever server.json says", () => {
      // The read-back's own script, apart from the server.json check before it.
      const script = /if curl -fsS "\$api\/latest" \| node -e '([\s\S]*?)'; then exit 0; fi/.exec(list.run!)?.[1];
      expect(script).toBeDefined();
      const dir = mkdtempSync(join(tmpdir(), "docsworth-mcp-readback-"));
      try {
        const other = { ...server, version: "0.0.1" };
        writeFileSync(join(dir, "server.json"), JSON.stringify(other));
        const answer = JSON.stringify({ server: other, _meta: { "io.modelcontextprotocol.registry/official": { isLatest: true } } });
        const read = (version: string) => spawnSync("node", ["-e", script!], { cwd: dir, input: answer, env: { PATH: process.env.PATH ?? "", VERSION: version }, encoding: "utf8" });
        expect(read("0.0.1").status).toBe(0); // the positive control
        const r = read(V);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("the registry has io.github.docsworth/docsworth 0.0.1 as its latest, unlike server.json at server.version");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("passes what the registry itself changes: a false or empty field left out", () => {
      // As it listed 0.7.0, with GITHUB_TOKEN's `"isRequired": false` left out (Go's omitempty),
      // and an empty field the other way.
      let dropped = 0;
      const r = listWith({
        latest: {
          edit: (s) => {
            for (const e of npmOf(s).environmentVariables ?? []) if (e.isRequired === false && delete e.isRequired) dropped++;
            Object.assign(npmOf(s), { runtimeArguments: [] });
          },
        },
      });
      expect(dropped).toBeGreaterThan(0);
      expect(r.status).toBe(0);
      expect(r.out).toContain(`the registry lists io.github.docsworth/docsworth ${V} as its latest`);
    });

    it("refuses a server.json that isn't this release before it signs in", () => {
      for (const s of [{ version: "0.0.1" }, { name: "io.github.someone/else" }, { packages: [{ registryType: "npm", identifier: "@acme/other", version: V }] }]) {
        const r = listWith({ server: s });
        expect(r.status).toBe(1);
        expect(r.out).toMatch(/^server\.json lists .*, not io\.github\.docsworth\/docsworth /m);
        expect(r.calls).toEqual(["logout"]);
      }
    });
  });
});
