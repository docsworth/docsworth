// Docusaurus, loaded from a site's own node_modules (a Docusaurus 3 site after `npm install`), for
// the fuzzers that hold the page view to it. It runs that site's code: use a checkout you trust.
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** The value given after `--name` on the command line, if any. */
export function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
}

export function loadDocusaurus(site: string) {
  const req = createRequire(join(resolve(site), "package.json"));
  /** An ES module of the site's, by package name. */
  const load = async (name: string) => (await import(pathToFileURL(req.resolve(name)).href)) as Record<string, unknown> & { default: unknown };
  const preprocess = (req("@docusaurus/mdx-loader/lib/preprocessor") as { default: (o: unknown) => string }).default;
  const version = (req("@docusaurus/mdx-loader/package.json") as { version: string }).version;
  return { req, load, preprocess, version };
}
