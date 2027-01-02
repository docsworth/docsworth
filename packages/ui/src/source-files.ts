// The files and folders a page describes, as a person names them: an address on GitHub, a path in this
// repository, or `owner/name/path`. Docsworth looks the commit up, so none is ever asked for. Nothing here draws.

import { AMONG_PAGES, amongPages, MAX_SOURCES, sameSource, SOURCE_REPO_RE, type SourceFile, validPath } from "../../../src/core/source-rules.js";
import type { Capabilities, PageSources, SourceState } from "./types.js";

export { sameSource, type SourceFile };

const HOW = "Paste the file's address on GitHub, or a folder's, or type its path in this repository, or owner/name/path.";
const A_PAGE = "That's in the folder the pages are in. Of this repository's files, a page can name only the others, such as a script.";
const HOLDS_THEM = "The folder the pages are in is inside that one. Of this repository's folders, a page can name only one with no pages in it.";
const NOT_A_FILE = "That address isn't a file's or a folder's. Open it on GitHub, then copy its address.";

/** GitHub's own link to a file at one commit: what comes after the commit is the file's path. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** This repository, whose files are named by their path alone: its name, and the folder its pages are in. */
export interface Own {
  repo: string;
  pages?: string;
}
export const ownOf = (caps: Pick<Capabilities, "repo" | "knowledge_root"> | null | undefined): Own | undefined => (caps?.repo ? { repo: caps.repo, pages: caps.knowledge_root } : undefined);

/** A file as it was read. `branch`: the name an address was read with, to be said. `or`: the file of this repository that it may be instead. */
export interface ReadAs {
  file: SourceFile;
  branch?: string;
  or?: SourceFile;
}

/**
 * What was pasted or typed, as a file on `host` (the GitHub the knowledge base is on); or why it isn't one. An
 * address elsewhere is refused: a repository of the same name here would be another. The branch in it isn't looked
 * at, since a page names a file on the default one, but where it ends can't be told: `blob/main/docs/deploy.sh` is
 * `docs/deploy.sh` on `main`, or `deploy.sh` on `main/docs`. A path of three names or more reads as `owner/name/path`
 * where it can, and may be this repository's own (`scripts/ci/deploy.sh`): with a `/` before it, it only is.
 */
export function readFile(given: string, host = "github.com", own?: Own): ReadAs | { why: string } {
  const text = given.trim();
  if (!text) return { why: HOW };
  const address = /^https?:\/\//i.test(text) ? text : text.toLowerCase().startsWith(`${host}/`) ? `https://${text}` : null;
  let parts: string[];
  let branch: string | undefined;
  if (address) {
    try {
      const url = new URL(address);
      const raw = host === "github.com" && url.hostname === "raw.githubusercontent.com";
      if (!raw && url.hostname.replace(/^www\./, "") !== host) return { why: `That address isn't on ${host}, the GitHub this knowledge base is on.` };
      parts = url.pathname.split("/").slice(1).map(decodeURIComponent);
      // A raw file's address has no word for what it is.
      if (raw) parts.splice(2, 0, "raw");
    } catch {
      return { why: NOT_A_FILE };
    }
    const [, , kind, ref] = parts;
    if (!kind || !["blob", "blame", "edit", "raw", "tree"].includes(kind)) return { why: NOT_A_FILE };
    branch = parts.splice(2, ref === "refs" ? 4 : 2).at(-1); // `blob/main`, or `raw/refs/heads/main`
  } else parts = text.split("/");
  if (parts.length > 1 && parts.at(-1) === "") parts.pop(); // a folder's `/`, which no page keeps
  const [owner, name, ...rest] = parts;
  const other = { repo: `${owner}/${name}`, path: rest.join("/") };
  const isOther = rest.length > 0 && SOURCE_REPO_RE.test(other.repo) && validPath(other.path);
  const typed = text.replace(/\/$/, "");
  const path = typed.replace(/^\.?\//, "");
  const here = own && !address && validPath(path) ? { repo: own.repo, path } : null;
  const file = here && (path !== typed || !isOther) ? here : isOther ? other : null;
  if (!file) return { why: address ? NOT_A_FILE : HOW };
  const amongThem = (f: SourceFile) => (own?.pages !== undefined && f.repo.toLowerCase() === own.repo.toLowerCase() ? amongPages(f.path, [own.pages]) : null);
  // An owner this repository has too is meant as one, as any is where the pages are the whole of this repository.
  const allPages = own?.pages !== undefined && amongPages("any", [own.pages]) === AMONG_PAGES;
  const or = here && file !== here && !allPages && owner!.toLowerCase() !== own!.repo.split("/")[0]!.toLowerCase() ? here : null;
  const why = amongThem(or ?? file);
  if (why) return { why: why === AMONG_PAGES ? A_PAGE : HOLDS_THEM };
  return { file, ...(branch && rest.length > 1 && !COMMIT.test(branch) ? { branch } : {}), ...(or ? { or } : {}) };
}

/** What a change to a page's files is: some to name, some to stop naming. The page's own list stays the server's: it can hold one this person isn't shown. */
export interface FilesChange {
  add: SourceFile[];
  remove: SourceFile[];
}
export const NO_FILES: FilesChange = { add: [], remove: [] };
export const changesFiles = (c: FilesChange) => c.add.length > 0 || c.remove.length > 0;

/** `change` with `file` named too, on a page that names `named`; or why not. */
export function withFile(change: FilesChange, file: SourceFile, named: readonly SourceFile[]): FilesChange | { why: string } {
  const off = change.remove.some((r) => sameSource(r, file));
  if (off) return { ...change, remove: change.remove.filter((r) => !sameSource(r, file)) };
  if ([...named, ...change.add].some((f) => sameSource(f, file))) return { why: "It's there already." };
  if (named.length - change.remove.length + change.add.length >= MAX_SOURCES) return { why: `A page names at most ${MAX_SOURCES} files.` };
  return { ...change, add: [...change.add, file] };
}

/** A draft's kept list, whatever is in storage: only what's shaped as a file. */
export const filesIn = (v: unknown): SourceFile[] =>
  Array.isArray(v) ? v.filter((f): f is SourceFile => SOURCE_REPO_RE.test(String(f?.repo)) && validPath(f?.path)).map(({ repo, path }) => ({ repo, path })) : [];

type Named = SourceState & SourceFile;
/** Its path as it's shown: a folder's ends in `/`. */
export const pathShown = (s: { path: string; folder?: true }) => (s.folder ? `${s.path}/` : s.path);
/** Those of a page's files this person is told of. */
export const namedIn = (r: PageSources | null | undefined): Named[] => (r?.checked && !r.problem ? r.sources.filter((s): s is Named => Boolean(s.repo && s.path)) : []);

/** One part of the line under a page's verified date: words, or a file's path. */
export type Said = string | { path: string };


/**
 * What the page was checked against, of the files it names: only what's known. A file named since it was
 * verified wasn't checked, and of one that can't be told, only that the page describes it, and whether it changed since the commit it's named at.
 */
export function sourceLine(sources: readonly Named[]): Said[] {
  const [one] = sources;
  if (!one) return [];
  const since = (n: string) => `, ${n}changed since`;
  const files = (n: number) => (sources.some((s) => s.folder) ? `${n} ${n === 1 ? "file or folder" : "files and folders"}` : `${n} ${n === 1 ? "file" : "files"}`);
  if (sources.length === 1) {
    if (one.checked) return ["Checked against ", { path: pathShown(one) }, `${one.day ? ` as it was on ${one.day}` : ""}${one.state === "changed" ? since("") : ""}`];
    return ["Describes ", { path: pathShown(one) }, one.checked === false ? ", not checked against it yet" : one.state === "changed" ? ", which changed since the version this page names" : ""];
  }
  const [checked, not, unknown] = [true, false, null].map((is) => sources.filter((s) => (s.checked ?? null) === is)) as [Named[], Named[], Named[]];
  const changed = checked.filter((s) => s.state === "changed").length;
  const parts: string[] = [];
  if (checked.length) parts.push(`checked against ${files(checked.length)}${changed ? since(checked.length === 1 ? "" : `${changed} `) : ""}`);
  const more = (n: number) => (checked.length ? `${n} more` : files(n));
  if (not.length) parts.push(`describes ${more(not.length)}, not checked against ${not.length === 1 ? "it" : "them"} yet`);
  const later = unknown.filter((s) => s.state === "changed").length;
  if (unknown.length) parts.push(`describes ${not.length && !checked.length ? `${unknown.length} more` : more(unknown.length)}${later ? `, ${unknown.length === 1 ? "" : `${later} `}changed since the version this page names` : ""}`);
  const line = parts.join("; ");
  return [`${line[0]!.toUpperCase()}${line.slice(1)}`];
}
