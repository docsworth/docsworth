import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Which docs site, if any, builds a folder of pages: init asks before it picks a knowledge
// root, adopt before it explains an index page. Only what a site's config says plainly is read.

export interface DocsSite {
  kind: "mkdocs" | "docusaurus";
  /** The config file, by its name in its directory: `mkdocs.yml`, say. */
  config: string;
  /** The folder of pages it builds, as an absolute path. */
  docs: string;
}

const MKDOCS = ["mkdocs.yml", "mkdocs.yaml"];
const DOCUSAURUS = ["js", "mjs", "cjs", "ts", "mts", "cts"].map((ext) => `docusaurus.config.${ext}`);

/**
 * The site whose config is in `dir`. MkDocs's pages are its `docs_dir` (default `docs`), read
 * from its line rather than parsed: an mkdocs.yml can carry Python tags (`!!python/name:…`).
 * Docusaurus's are `docs`, its default, since its config is code.
 */
export function siteIn(dir: string): DocsSite | null {
  const mkdocs = MKDOCS.find((f) => existsSync(join(dir, f)));
  if (mkdocs) {
    const set = /^docs_dir:[ \t]*(["']?)([^"'#\r\n]*?)\1[ \t]*(?:#.*)?$/m.exec(readFileSync(join(dir, mkdocs), "utf8"));
    return { kind: "mkdocs", config: mkdocs, docs: resolve(dir, set?.[2] || "docs") };
  }
  const docusaurus = DOCUSAURUS.find((f) => existsSync(join(dir, f)));
  return docusaurus ? { kind: "docusaurus", config: docusaurus, docs: resolve(dir, "docs") } : null;
}

/** The site that builds `knowledge`, from a config in a directory between it and the repo, if any. */
export function siteBuilding(repo: string, knowledge: string): DocsSite | null {
  for (let dir = dirname(knowledge); ; dir = dirname(dir)) {
    const site = siteIn(dir);
    if (site?.docs === knowledge) return site;
    if (dir === repo || dir === dirname(dir)) return null;
  }
}

/** How many markdown pages are under `dir` (directories starting with a dot skipped, as the loader does). */
export function countPages(dir: string): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true }))
    if (e.isFile() && e.name.endsWith(".md") && !/(^|[/\\])\./.test(join(e.parentPath, e.name).slice(dir.length))) n++;
  return n;
}
