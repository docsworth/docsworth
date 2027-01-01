import { posix } from "node:path";
import { type AttachmentType, checkFile, SUFFIX, uprightJpeg } from "./attachments.js";
import { draftSlug, numbered } from "./draft-name.js";
import { UserError } from "./errors.js";
import { writeSegment } from "./move.js";

// What `docsworth import` does the same whatever it imports from: which pages to take, what each is
// named, which files go beside them, and plain text written as Markdown.

/** What an import can't do as asked, said to the person who asked. */
export class ImportError extends UserError {}

/** Which pages to take: by name, or by the end of its path (`Team/Wiki`), each with all under it. */
export interface Pick {
  only?: readonly string[];
  skip?: readonly string[];
}

/** One accent can be written two ways (macOS's files, Notion's, Confluence's titles). */
export const nfc = (s: string) => s.normalize("NFC");

/**
 * Which of the pages `pick` takes, each given by its trail: the names from the top to it. `under`,
 * where `only` names some, says whether a trail is in one of those. `where` is what has them.
 */
export function picker(trails: Iterable<readonly string[]>, pick: Pick, where: string): { picked: (trail: readonly string[]) => boolean; under: ((trail: readonly string[]) => boolean) | null } {
  if (!pick.only?.length && !pick.skip?.length) return { picked: () => true, under: null };
  const fold = (s: string) => nfc(s).toLowerCase();
  // By trail and not by path, since a title can hold a `/`.
  const keyOf = (trail: readonly string[]) => trail.map(fold).join("\0");
  const paths = new Map<string, string>(); // each page and each folder around one: key → path as shown
  for (const t of trails) {
    // Up from the page itself to the first that's known, since all above that one are too.
    let key = keyOf(t);
    for (let n = t.length; n > 0 && !paths.has(key); n--) {
      paths.set(key, t.slice(0, n).join("/"));
      key = key.slice(0, Math.max(0, key.lastIndexOf("\0")));
    }
  }
  const pathOf = (key: string) => key.replaceAll("\0", "/");
  const find = (option: "--only" | "--skip", name: string) => {
    const want = fold(name).replace(/^\/+|\/+$/g, "");
    const named = [...paths.keys()].filter((k) => pathOf(k) === want || pathOf(k).endsWith(`/${want}`));
    // A whole path is the one meant to take; what's skipped is skipped wherever it is.
    const whole = option === "--only" ? named.filter((k) => pathOf(k) === want) : [];
    const found = whole.length ? whole : named;
    if (!want || !found.length) throw new ImportError(`${option} \`${name}\` names no page or folder of ${where}`);
    return found;
  };
  const only = (pick.only ?? []).map((name) => {
    const found = find("--only", name).sort((a, b) => (pathOf(a) < pathOf(b) ? -1 : 1));
    if (found.length > 1) throw new ImportError(`--only \`${name}\` could be ${found.slice(0, 5).map((f) => paths.get(f)).join(" or ")}${found.length > 5 ? ", or others" : ""}: give more of its path`);
    return found[0]!;
  });
  const skip = (pick.skip ?? []).flatMap((name) => find("--skip", name));
  const inOne = (of: readonly string[], key: string) => of.some((k) => key === k || key.startsWith(`${k}\0`));
  return {
    picked: (trail) => (!only.length || inOne(only, keyOf(trail))) && !inOne(skip, keyOf(trail)),
    under: only.length ? (trail) => inOne(only, keyOf(trail)) : null,
  };
}

/** Names the root's own pages have (docs/format-spec.md, "Repo layout"). */
const RESERVED = new Set(["index", "glossary"]);

/** A title's name, as a drafted page's; one with no Latin letter or digit goes by `otherwise`, if there is one. */
export function stemFor(title: string, otherwise: string | null): string {
  return /[a-z0-9]/i.test(title.normalize("NFKD")) || !otherwise ? draftSlug(title) : otherwise;
}

/** Names pages, each with an id no page has and a path no file has: one taken is numbered. */
export function namer(known: { ids: ReadonlySet<string>; paths: ReadonlySet<string> }): (dir: string, stem: string) => { id: string; path: string } {
  const ids = new Set(known.ids);
  const next = new Map<string, number>(); // the number each stem is tried with next
  return (dir, stem) => {
    for (let n = next.get(stem) ?? (RESERVED.has(stem) ? 2 : 1); ; n++) {
      const id = numbered(stem, n);
      const path = `${dir}/${id}.md`;
      if (ids.has(id) || known.paths.has(path)) continue;
      next.set(stem, n + 1);
      ids.add(id);
      return { id, path };
    }
  };
}

/** Whether a link can name the page at `path`: Docsworth reads a `#` or `?` in one as the path's end. */
export const linkable = (path: string) => !/[#?]/.test(path);
/** `to`, a `linkable` path, as a link on the page at `from` writes it. */
export const relativeTo = (from: string, to: string) =>
  posix.relative(posix.dirname(from), to).split("/").map((s) => writeSegment(s)!).join("/");

/** A file as an attachment: an upload's checks, and a photo that carries metadata taken without it, where it shows the same. */
export function asAttachment(bytes: Buffer): { type: AttachmentType; bytes: Buffer } | { refused: string } {
  const checked = checkFile(bytes);
  const upright = "refused" in checked ? uprightJpeg(bytes) : null;
  return upright ? checkFile(upright) : checked;
}

/** An attachment's name on its page: its own as uploads allow it, its extension what its bytes are. */
export function attachmentName(path: string, type: AttachmentType, taken: ReadonlySet<string>): string {
  const stem =
    posix
      .basename(path, posix.extname(path))
      .toLowerCase()
      .normalize("NFKD")
      .replace(/\p{M}+/gu, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 56) || "file";
  for (let n = 1; ; n++) {
    const name = `${numbered(stem, n)}${SUFFIX[type]}`;
    if (!taken.has(name)) return name;
  }
}

/** Plain text as Markdown: what would be emphasis, a strike, code, a link, HTML, an entity or a cell's end is escaped; an `_` within a word is none. */
export function inline(text: string): string {
  return text.replace(/[\\`*[\]<|~]|&(?=#?\w+;)|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\$&");
}
