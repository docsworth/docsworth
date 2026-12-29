import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

// The SBOM a release publishes holds the packages the CLI needs when it runs: every one, once, and no other.
// `npm sbom --omit dev` left four out of 0.9.0's (debug, ms, yaml and entities), since something in this repository
// also uses each for development.

type Sbom = { metadata: { component: { "bom-ref": string } }; components: { "bom-ref": string; name: string; version: string }[]; dependencies: { ref: string; dependsOn: string[] }[] };
type Tree = { dependencies?: Record<string, Tree & { version?: string }> };

const OURS = Object.keys((JSON.parse(readFileSync("package.json", "utf8")) as { dependencies: Record<string, string> }).dependencies).sort();
const nameOf = (id: string) => id.slice(0, id.lastIndexOf("@"));

/** The command a workflow writes its SBOM with. */
const command = (workflow: string) => /^ *(\S.*) > sbom\.cdx\.json$/m.exec(readFileSync(`.github/workflows/${workflow}.yml`, "utf8"))![1]!;

/** What `npm ls` finds installed for production. An optional peer that isn't there has no version. */
function production(): string[] {
  const found = new Set<string>();
  const walk = (tree: Tree) => {
    for (const [name, dep] of Object.entries(tree.dependencies ?? {})) {
      if (dep.version) found.add(`${name}@${dep.version}`);
      walk(dep);
    }
  };
  walk(JSON.parse(execFileSync("npm", ["ls", "--omit=dev", "--all", "--workspaces=false", "--json"], { encoding: "utf8" })) as Tree);
  return [...found].sort();
}

describe.each(["release", "ci"])("the SBOM %s.yml makes", (workflow) => {
  let sbom: Sbom;
  beforeAll(() => {
    const r = spawnSync("bash", ["-e", "-c", command(workflow)], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    expect(r.status, r.stderr).toBe(0); // npm may say something there, such as that there's a newer npm
    sbom = JSON.parse(r.stdout) as Sbom;
  }, 60_000);

  it("lists exactly what npm ls says the CLI needs, each once", () => {
    const expected = production();
    expect(expected.map(nameOf)).toEqual(expect.arrayContaining(OURS)); // so there's something to compare with
    expect(sbom.components.map((c) => `${c.name}@${c.version}`).sort()).toEqual(expected);
  });

  it("says what needs what, of those packages alone", () => {
    const root = sbom.metadata.component["bom-ref"];
    const refs = [root, ...sbom.components.map((c) => c["bom-ref"])];
    expect(sbom.dependencies.map((d) => d.ref).sort()).toEqual(refs.sort());
    expect(sbom.dependencies.flatMap((d) => d.dependsOn).filter((on) => !refs.includes(on))).toEqual([]);
    // Not entities: commonmark needs it, and this package itself only for its tests.
    expect(sbom.dependencies.find((d) => d.ref === root)!.dependsOn.map(nameOf).sort()).toEqual(OURS);
  });
});

// With a stand-in for npm, so that each case holds whichever npm runs the tests.
describe("scripts/sbom.mjs", () => {
  const lock = {
    name: "@acme/cli",
    packages: {
      "": { dependencies: { a: "1" }, devDependencies: { b: "1", tool: "1" } },
      "node_modules/a": { version: "1.0.0", dependencies: { b: "1", c: "1" } },
      "node_modules/b": { version: "1.0.0", dependencies: { c: "1" } },
      "node_modules/c": { version: "1.0.0" },
      "node_modules/tool": { version: "1.0.0", dev: true, dependencies: { b: "1" } },
    },
  };
  const part = (name: string, properties: object[] = []) => ({ "bom-ref": `${name}@1.0.0`, name, version: "1.0.0", scope: "required", properties });
  const at = (path: string) => ({ name: "cdx:npm:package:path", value: `node_modules/${path}` });
  const bundled = { name: "cdx:npm:package:bundled", value: "true" };
  /** A copy that's installed for development alone. */
  const devCopy = (name: string) => ({ ...part(name, [at(`tool/node_modules/${name}`), { name: "cdx:npm:package:development", value: "true" }]), scope: "optional" });
  const needs = (name: string, ...on: string[]) => ({ ref: `${name}@1.0.0`, dependsOn: on.map((n) => `${n}@1.0.0`) });

  const run = (components: object[], dependencies: object[], exit = 0) => {
    const dir = mkdtempSync(join(tmpdir(), "docsworth-sbom-"));
    try {
      writeFileSync(join(dir, "package-lock.json"), JSON.stringify(lock));
      writeFileSync(join(dir, "npm.json"), JSON.stringify({ metadata: { component: part("cli") }, components, dependencies }));
      writeFileSync(join(dir, "npm"), `#!/bin/bash\ncat "${dir}/npm.json"\nexit ${exit}\n`);
      chmodSync(join(dir, "npm"), 0o755);
      return spawnSync(process.execPath, [resolve("scripts/sbom.mjs")], { cwd: dir, env: { PATH: `${dir}:${process.env.PATH ?? ""}` }, encoding: "utf8" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("keeps one of a package npm lists for each copy, with what any copy needs, and nothing of development's", () => {
    const r = run(
      [part("a", [at("a"), bundled]), devCopy("b"), part("b", [at("b")]), devCopy("b"), part("c"), devCopy("tool")],
      [needs("cli", "a", "b", "tool"), needs("a", "b", "c"), needs("b"), needs("b", "c", "tool"), needs("b"), needs("c"), needs("tool", "b")],
    );
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual({
      metadata: { component: { ...part("cli"), name: "@acme/cli" } },
      components: [part("a", [bundled]), part("b"), part("c")],
      dependencies: [needs("cli", "a"), needs("a", "b", "c"), needs("b", "c"), needs("c")],
    });
  });

  it("refuses a list from npm that's short a package the CLI needs, naming it", () => {
    const r = run([part("a"), part("b"), part("tool")], [needs("cli", "a")]);
    expect([r.status, r.stdout]).toEqual([1, ""]);
    expect(r.stderr).toContain("Error: npm's list of parts has no c@1.0.0, which the CLI needs\n");
  });

  it("writes nothing when npm fails, whatever npm printed", () => {
    const r = run([part("a"), part("b"), part("c")], [needs("cli", "a")], 3);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("Command failed: npm sbom");
  });
});
