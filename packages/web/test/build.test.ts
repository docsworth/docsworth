// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { describe, expect, it } from "vitest";

// Reading a page loads no editor code: CodeMirror and the edit screen are chunks of their own,
// loaded the first time someone edits. Built with the app's own Vite config, in memory.

const WEB = fileURLToPath(new URL("..", import.meta.url));

interface Chunk {
  type: "chunk";
  fileName: string;
  isEntry: boolean;
  imports: string[];
  dynamicImports: string[];
  moduleIds: string[];
  code: string;
}

async function chunks(): Promise<Chunk[]> {
  const outDir = mkdtempSync(join(tmpdir(), "docsworth-web-build-"));
  try {
    const result = await build({ root: WEB, configFile: join(WEB, "vite.config.ts"), logLevel: "silent", build: { outDir, write: false } });
    const outputs = (Array.isArray(result) ? result : [result]) as { output: (Chunk | { type: "asset" })[] }[];
    return outputs.flatMap((o) => o.output.filter((c): c is Chunk => c.type === "chunk"));
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

const EDITOR = /[\\/]node_modules[\\/]@(codemirror|lezer)[\\/]|[\\/]packages[\\/]ui[\\/]src[\\/](edits\.ts|codemirror\.ts|components[\\/]edit(or)?\.tsx)$/;

describe("the web app's build", () => {
  it("keeps CodeMirror and the edit screen out of what reading a page loads", { timeout: 60_000 }, async () => {
    const all = await chunks();
    const byFile = new Map(all.map((c) => [c.fileName, c]));
    const entry = all.filter((c) => c.isEntry);
    expect(entry).toHaveLength(1);
    // The entry and everything it imports statically: what a page view loads.
    const read = new Set<Chunk>();
    const visit = (c: Chunk) => {
      if (read.has(c)) return;
      read.add(c);
      for (const f of c.imports) visit(byFile.get(f)!);
    };
    visit(entry[0]!);
    const leaked = [...read].flatMap((c) => c.moduleIds.filter((id) => EDITOR.test(id)));
    expect(leaked).toEqual([]);
    // They're there, in chunks the app loads on demand.
    const lazy = all.filter((c) => !read.has(c));
    expect(lazy.some((c) => c.moduleIds.some((id) => /@codemirror[\\/]view[\\/]/.test(id)))).toBe(true);
    expect(lazy.some((c) => c.moduleIds.some((id) => /packages[\\/]ui[\\/]src[\\/]components[\\/]edit\.tsx$/.test(id)))).toBe(true);
    // Only Markdown's grammar: not the HTML, CSS and JavaScript ones that `markdown()` brings.
    expect(all.flatMap((c) => c.moduleIds.filter((id) => /@codemirror[\\/]lang-(html|css|javascript)[\\/]/.test(id)))).toEqual([]);
  });
});
