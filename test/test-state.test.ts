import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

// Docsworth keeps logs and tokens under $XDG_STATE_HOME, else the person's own home. Each test worker has a state directory of its
// own (setup-state.ts), but a process given an `env` of a test's own has only what's in it: one test left seven folders in the
// person's home at each run, some 7,000 of them by the time anyone looked.

const { workspaces } = JSON.parse(readFileSync("package.json", "utf8")) as { workspaces: string[] };
/** The tests and scripts of the CLI and of each package here, but for this file. */
const files = [".", ...workspaces].flatMap((of) => [join(of, "test"), join(of, "scripts")]).flatMap((dir) => {
  try {
    return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /\.(?:tsx?|mjs)$/.test(f) && !f.includes("node_modules")).map((f) => join(dir, f));
  } catch {
    return [];
  }
}).filter((f) => f !== join("test", "test-state.test.ts"));

/** The objects in `text` that give a process the person's own HOME, and a PATH as any process needs, each from its brace to the one that ends it. */
function envs(text: string): string[] {
  return [...text.matchAll(/\bHOME: process\.env\.HOME\b/g)].map(({ index }) => {
    // Back over any `${…}` before it, to the brace that's still open.
    let from = index;
    for (let closed = 0; from > 0 && !(text[--from] === "{" && closed-- === 0); ) if (text[from] === "}") closed++;
    let depth = 0;
    let to = from;
    do depth += text[to] === "{" ? 1 : text[to] === "}" ? -1 : 0;
    while (depth > 0 && ++to < text.length);
    return text.slice(from, to + 1);
  }).filter((env) => /\bPATH:/.test(env));
}

it("no test or script starts a process with the person's HOME and nowhere else to keep its state", () => {
  const found = files.flatMap((f) => envs(readFileSync(f, "utf8")).map((env) => ({ f, own: env.includes("XDG_STATE_HOME") })));
  expect(found.filter((x) => x.f.endsWith("mcp.e2e.test.ts"))).toHaveLength(1); // it does find them,
  expect(found.some((x) => x.f.startsWith("packages"))).toBe(true); // in the packages too
  expect(found.filter((x) => !x.own).map((x) => x.f)).toEqual([]);
});
