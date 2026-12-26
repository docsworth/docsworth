import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { canSee, type Identity, visiblePages } from "./acl.js";
import { assetsDir, MAX_ATTACHMENT_BYTES, ownsAttachment } from "./attachments.js";
import { type Codeowners, CODEOWNERS_LOCATIONS, parseCodeowners, resolveTeamOwner } from "./codeowners.js";
import { Parser } from "./commonmark.js";
import { frontmatterSpan } from "./frontmatter.js";
import type { GitTreeEntry } from "./github.js";
import type { RepoTree } from "./landing.js";
import { EXTERNAL, linkPath, pageLinks, pageRoute, readDestination } from "./links.js";
import { checkDestination, linksTo, MOVE_TO_MAX, type Rewrite, rewriteLinks, SEGMENT } from "./move.js";
import type { PageTemplate } from "./page-templates.js";
import { readRegular } from "./regular-file.js";
import { type Page, type Repo, resolveLink } from "./repo.js";
import { ACL_INTERNAL } from "./schema.js";
import { type FileChange, gitBlobSha, gitTreeOf, gitTreeSha } from "./writes.js";

// Moving a folder: every page under it that the mover can see, with its attachments, and the links
// that name them (move.ts), as one change. This plans it, from one listing of the knowledge root at
// one commit; the service shows the plan, or lands it. A page the mover can't see is never read here
// and changes nothing here: not a count, a problem or a word. It stays where it is, and the app says
// that a folder may hold such pages whether or not this one does.

/** The most files one folder's move changes: a page of GitHub's list of a PR's files. */
export const MAX_MOVE_FILES = 100;
/** The most pages read from GitHub because the checkout is behind; past it, the checkout is to be updated. */
const TEXTS_READ = 5;
/** The most changed text one request carries. */
const TEXT_MAX = 20 * 1024 * 1024;

export const FOLDER_SHAPE =
  "a folder's new path must be under the knowledge root, at most 200 characters, each segment at most 100 letters, digits, `.`, `-` and `_`, starting with a letter or digit and not ending .assets or, for the last, .md";

/** `to`, read as a folder under the knowledge root that `from` (a repo path) can move to: its repo path, or why not. */
export function checkFolder(knowledgeRoot: string, from: string, to: unknown): { path: string } | { refused: string } {
  if (typeof to !== "string" || !to || to.length > MOVE_TO_MAX) return { refused: FOLDER_SHAPE };
  const segments = to.split("/");
  if (!segments.every((s) => SEGMENT.test(s) && !s.endsWith(".assets")) || to.endsWith(".md")) return { refused: FOLDER_SHAPE };
  const path = posix.join(knowledgeRoot, to);
  if (path === from) return { refused: "that's the folder's own path" };
  if (path.startsWith(`${from}/`) || from.startsWith(`${path}/`)) return { refused: "a folder can't move into itself, or into a folder it's in" };
  return { path };
}

/** What stops any answer about a move: a checkout behind the default branch, or a listing GitHub gives only in part. */
export class MoveStopped extends Error {}

/** Something that refuses the move. `page`: whose it is, or null where it's about the new path alone. */
export type MoveProblem =
  | { page: Page | null; text: string }
  /** A link that can't be kept, on `page` (or, `copy`, on its verified version): the service words it, as `page` shows it to the reader. */
  | { page: Page; link: Extract<Rewrite, { refused: unknown }>; copy?: true };

export interface FolderMove {
  /** Each page that moves, by where it goes. */
  pages: { page: Page; to: string }[];
  /** How many attachments go with them. */
  attachments: number;
  /** The other pages whose links are rewritten. */
  linking: Page[];
  /** Where each file goes, and each folder a page moves from: what a link to it follows. */
  moves: ReadonlyMap<string, string>;
  problems: MoveProblem[];
  /** The pages CODEOWNERS gives another owner where they'd go. */
  disowned: Page[];
  /** Links to what moves that aren't rewritten: raw HTML, and docs-site and GitHub URLs. */
  left: number;
  /** Templates on offer that link to a page that moves, and those that start pages in the folder, by name. */
  templates: { linking: string[]; starting: string[] };
  /** How many files change. */
  files: number;
  /** What was planned, as one id: the same pages, texts and places give the same one. */
  seen: string;
  changes: FileChange[];
  /** The id of the whole tree once `changes` are in it (`CommitHow.tree`). */
  tree: () => string;
}

export interface FolderMoveRequest {
  repo: Repo;
  who: Identity;
  /** Repo paths, checked (`checkFolder`). */
  from: string;
  to: string;
  tree: RepoTree;
  ref: string;
  /** Where the pages are, as refusals name it: the default branch, or `disk`. */
  base: string;
  /** Local mode: the folder itself, whose disk may take two spellings of a name for one. */
  local: boolean;
  /** Whether a text read at `ref` is still the page the checkout has: its id, owner and audience. */
  same: (text: string, page: Page) => boolean;
  templates: readonly PageTemplate[];
  /** Local mode: the pages whose verified version links to what moves, each with that version's blob, and the links in one that can't be kept. */
  copies?: (moves: ReadonlyMap<string, string>, movesOf: MovesOf) => { changed: readonly { page: Page; blob: string }[]; problems: readonly MoveProblem[] };
}

/** What moves, as the links in `body`, a text of `page`'s, are to be read. */
export type MovesOf = (page: Page, body: string) => ReadonlyMap<string, string>;

interface Listing {
  /** Every entry under the knowledge root, by repo path. */
  entries: Map<string, GitTreeEntry>;
  /** The directories above it, from the root down: each one's entries, and the name of the next. */
  above: { entries: GitTreeEntry[]; next: string }[];
}

/** Plan the move of `from` to `to`, everything read at commit `ref`. */
export async function planFolderMove(req: FolderMoveRequest): Promise<FolderMove> {
  const { repo, who, from, to, tree, ref, local } = req;
  const root = repo.config.knowledge_root;
  const behind = () => new MoveStopped(local ? `\`${posix.relative(root, from)}\` changed on disk while this was read; try again` : `${req.base} has changes the server's checkout doesn't; update the checkout, then try again`);
  const listing = await list(tree, ref, root, behind);
  const { entries } = listing;
  if (!local) await sameOwners(repo, tree, listing, behind);

  // The pages the mover can see, as they are at `ref`. Each is the checkout's, or read again there.
  const texts = await changedTexts(req, entries, behind);
  const bodyOf = (p: Page) => {
    const text = texts.get(p);
    return text === undefined ? p.body : text.slice(frontmatterSpan(text)?.bodyStart ?? 0);
  };
  const visible = visiblePages(repo, who).filter((p) => entries.has(p.path));
  const moving = visible.filter((p) => p.path.startsWith(`${from}/`));
  if (moving.length < visiblePages(repo, who).filter((p) => p.path.startsWith(`${from}/`)).length) throw behind();
  // A page that's a link or a directory there isn't the checkout's page, whatever it's named.
  if (visible.some((p) => !isPageFile(p.path, entries.get(p.path)!, root))) throw behind();

  const problems: MoveProblem[] = [];
  const goes = (path: string) => to + path.slice(from.length);
  const carried = attachments(moving, entries, problems);
  const moves = new Map<string, string>();
  for (const path of [...moving.map((p) => p.path), ...carried.map((a) => a.path)])
    // Every folder it's in goes too, to a link: up to the one that moves.
    for (let p = path; p.length >= from.length && !moves.has(p); p = posix.dirname(p)) moves.set(p, goes(p));

  destinations(req, moving, visible, goes, entries, problems);
  const routes = movedRoutes(repo, visible, moves);
  const movesOf: MovesOf = (page, body) => withRoutes(page, body, moves, routes);

  // Each text as it will be, from the bytes at `ref`: a page whose links stay as they are moves as its blob.
  const creates: FileChange[] = [];
  const updates: FileChange[] = [];
  const linking: Page[] = [];
  let sent = 0;
  const rewritten = async (p: Page, at: string): Promise<Buffer | null> => {
    const trial = rewriteLinks(bodyOf(p), p.path, at, movesOf(p, bodyOf(p)));
    if (!("refused" in trial) && !trial.rewritten) return null;
    const text = texts.get(p) ?? (await textAt(req, p, entries.get(p.path)!.sha, behind));
    const head = text.slice(0, frontmatterSpan(text)?.bodyStart ?? 0);
    const body = text.slice(head.length);
    const r = rewriteLinks(body, p.path, at, movesOf(p, body));
    if ("refused" in r) problems.push({ page: p, link: r });
    else if (gitBlobSha(Buffer.from(text, "utf8")) !== entries.get(p.path)!.sha) problems.push({ page: p, text: `\`${p.id}\` isn't UTF-8 text, so its links can't be rewritten: save it as UTF-8 first` });
    else {
      const bytes = Buffer.from(head + r.body, "utf8");
      sent += bytes.length;
      return bytes;
    }
    return null;
  };
  for (const p of moving) {
    const e = entries.get(p.path)!;
    const mode = e.mode as "100644" | "100755";
    const bytes = await rewritten(p, goes(p.path));
    creates.push(bytes ? { path: goes(p.path), bytes, mode, from: p.path } : { path: goes(p.path), blob: e.sha, mode, from: p.path });
  }
  for (const a of carried) creates.push({ path: goes(a.path), blob: a.sha, mode: a.mode as "100644" | "100755", from: a.path });
  for (const p of visible) {
    if (moves.has(p.path) || !linksTo(bodyOf(p), p.path, moves)) continue;
    const before = problems.length;
    const bytes = await rewritten(p, p.path);
    if (bytes) updates.push({ path: p.path, bytes, mode: entries.get(p.path)!.mode as "100644" | "100755" });
    if (bytes || problems.length > before) linking.push(p);
  }
  // A page whose verified version alone links in changes, too: what its readers are given does.
  const copies = req.copies?.(moves, movesOf);
  problems.push(...(copies?.problems ?? []));
  for (const { page } of copies?.changed ?? []) if (!moves.has(page.path) && !linking.includes(page)) linking.push(page);

  const files = 2 * (moving.length + carried.length) + linking.length;
  if (files > MAX_MOVE_FILES)
    problems.push({ page: null, text: `this would change ${files} files, and one move changes at most ${MAX_MOVE_FILES} (two for each page or attachment that moves, one for each page that links in): move its subfolders one at a time` });
  if (!local && sent > TEXT_MAX) problems.push({ page: null, text: `this would rewrite ${Math.ceil(sent / 1024 / 1024)} MB of text, and one move rewrites at most ${TEXT_MAX / 1024 / 1024}: move its subfolders one at a time` });

  const org = repo.config.github.org;
  const pages = moving.map((page) => ({ page, to: goes(page.path) }));
  const links = leftLinks(repo, visible, bodyOf, moves, routes);
  return {
    pages,
    attachments: carried.length,
    linking,
    moves,
    problems,
    disowned: pages.filter((m) => !owns(repo.codeowners, m.to, org, m.page.owner_team)).map((m) => m.page),
    left: links,
    templates: {
      linking: req.templates.filter((t) => linksTo(t.body, t.path, moves)).map((t) => t.name),
      // Only a folder a page the mover can see moves from: another says nothing they didn't know.
      starting: req.templates.filter((t) => moves.has(posix.dirname(t.path))).map((t) => t.name),
    },
    files,
    seen: digest(from, to, entries, moving, carried, linking, copies?.changed ?? []),
    // New files first, then the links, then what's gone: a stop part-way through a folder's loses no text.
    changes: [...creates, ...updates, ...[...moving, ...carried].map((f): FileChange => ({ path: f.path, delete: true }))],
    tree: () => treeAfter(listing, root, [...creates, ...updates], [...moving, ...carried].map((f) => f.path)),
  };
}

/** The knowledge root's files at `ref`, whole, and the directories above it. */
async function list(tree: RepoTree, ref: string, root: string, behind: () => Error): Promise<Listing> {
  const partly = (where: string) => new MoveStopped(`GitHub listed \`${where || "."}\` only in part, so what's in the way of a move there can't be told: try again, or move the folder by hand`);
  const above: Listing["above"] = [];
  let sha = await tree.rootTree(ref);
  for (const next of root.split("/").filter(Boolean)) {
    const t = await tree.tree(sha);
    if (t.truncated) throw partly(above.map((a) => a.next).join("/"));
    const e = t.tree.find((x) => x.path === next);
    if (e?.type !== "tree") throw behind();
    above.push({ entries: t.tree, next });
    sha = e.sha;
  }
  const t = await tree.tree(sha, { recursive: true });
  if (t.truncated) throw partly(root);
  return { entries: new Map(t.tree.map((e) => [posix.join(root, e.path), e])), above };
}

/**
 * A checkout's `bytes` as the file whose blob is `sha`, or null where they're another's. It's the
 * same file with CRLF for any of its LFs too, as git's `autocrlf` (Git for Windows' default) checks
 * it out: no page read from such a checkout is the branch's bytes, so without this each would count
 * as changed there. (verify, which vouches for a text, takes only the whole conversion: `isVersion`.)
 */
function asCommitted(bytes: Buffer, sha: string): Buffer | null {
  if (gitBlobSha(bytes) === sha) return bytes;
  const lf = Buffer.from(bytes.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
  return gitBlobSha(lf) === sha ? lf : null;
}

/** CODEOWNERS is read from the checkout, and must be the one at the commit the move is planned at. */
async function sameOwners(repo: Repo, tree: RepoTree, { above, entries }: Listing, behind: () => Error): Promise<void> {
  const top = above[0]?.entries ?? [...entries].filter(([p]) => !p.includes("/")).map(([, e]) => e);
  for (const at of CODEOWNERS_LOCATIONS) {
    const [dir, name] = at.includes("/") ? (at.split("/") as [string, string]) : [null, at];
    const d = dir === null ? undefined : top.find((e) => e.path === dir && e.type === "tree");
    if (dir !== null && !d) continue;
    const there = (d ? (await tree.tree(d.sha)).tree : top).find((e) => e.path === name && e.type === "blob");
    if (!there) continue;
    if (repo.codeowners.path !== at || !asCommitted(readFileSync(join(repo.root, at)), there.sha)) throw behind();
    return;
  }
  if (repo.codeowners.path !== null) throw behind();
}

/** Whether the loader reads this entry as a page: a `.md` file, no link, in no dot-directory under the root. */
const isPageFile = (path: string, e: GitTreeEntry, root: string) =>
  e.type === "blob" && e.mode !== "120000" && path.endsWith(".md") && !posix.relative(root, path).split("/").slice(0, -1).some((s) => s.startsWith("."));

/**
 * The texts at `ref` of the visible pages that aren't the checkout's there. A page the checkout
 * doesn't have can't be judged (its audience isn't known), so the move waits for the checkout; one
 * the mover can't see, or that didn't load, is never read.
 */
async function changedTexts(req: FolderMoveRequest, entries: ReadonlyMap<string, GitTreeEntry>, behind: () => Error): Promise<Map<Page, string>> {
  const { repo, who, tree, ref } = req;
  const invalid = new Set(repo.invalid.map((i) => i.path));
  const changed: Page[] = [];
  for (const [path, e] of entries) {
    if (!isPageFile(path, e, repo.config.knowledge_root) || invalid.has(path)) continue;
    const p = repo.byPath.get(path);
    if (!p) throw behind();
    if (!canSee(p, who) || e.sha === p.blob) continue;
    // What the load read, not what's on the disk by now.
    const bytes = readRegular(join(repo.root, p.path))?.bytes;
    if (!bytes || gitBlobSha(bytes) !== p.blob || !asCommitted(bytes, e.sha)) changed.push(p);
  }
  if (changed.length > TEXTS_READ) throw behind();
  const texts = new Map<Page, string>();
  for (const p of changed) {
    const f = await tree.file(p.path, ref);
    if (!f || !req.same(f.text, p)) throw behind();
    texts.set(p, f.text);
  }
  return texts;
}

/** A page's text at `ref`, whose blob there is `sha`: the checkout's file where it's the same, so GitHub isn't asked for it. */
async function textAt(req: FolderMoveRequest, p: Page, sha: string, behind: () => Error): Promise<string> {
  if (!req.local) {
    const bytes = readRegular(join(req.repo.root, p.path))?.bytes;
    const there = bytes && asCommitted(bytes, sha);
    if (there) return there.toString("utf8");
  }
  const f = await req.tree.file(p.path, req.ref);
  if (!f || f.sha !== sha || !req.same(f.text, p)) throw behind();
  return f.text;
}

/** The files under each moving page's `.assets/`, which go with it, or why one can't: as a page's own move (`attachmentsAt`). */
function attachments(moving: readonly Page[], entries: ReadonlyMap<string, GitTreeEntry>, problems: MoveProblem[]): { path: string; sha: string; mode: string }[] {
  const dirs = new Map(moving.map((p) => [assetsDir(p.path), p]));
  const out: { path: string; sha: string; mode: string }[] = [];
  const cant = new Set<Page>();
  for (const [path, e] of entries) {
    if (dirs.has(path) && e.type !== "tree") cant.add(dirs.get(path)!);
    if (e.type === "tree") continue;
    for (let d = posix.dirname(path); d.includes("/"); d = posix.dirname(d)) {
      const p = dirs.get(d);
      if (!p) continue;
      if (e.type !== "blob" || (e.mode !== "100644" && e.mode !== "100755") || !ownsAttachment(p.path, path)) cant.add(p);
      // In a folder, a file past the limit is never read, and its listing says so in place of its blob.
      else if (e.sha.startsWith("over ")) problems.push({ page: p, text: `\`${p.id}\`'s attachment \`${posix.basename(path)}\` is over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB, which a move in the folder doesn't carry: move it by hand` });
      else out.push({ path, sha: e.sha, mode: e.mode });
    }
  }
  for (const p of cant)
    problems.push({ page: p, text: `\`${p.id}\`'s attachments directory (\`${posix.basename(assetsDir(p.path))}/\`) holds a Markdown file, another \`.assets\` directory, a link or a submodule, which a move doesn't carry: move it by hand` });
  return out;
}

/** Every page's new place: its name one a move can write, nothing there, and no file where a folder would go. */
function destinations(req: FolderMoveRequest, moving: readonly Page[], visible: readonly Page[], goes: (path: string) => string, entries: ReadonlyMap<string, GitTreeEntry>, problems: MoveProblem[]): void {
  const root = req.repo.config.knowledge_root;
  const shown = (path: string) => posix.relative(root, path);
  const said = new Set<string>();
  const say = (page: Page | null, about: string, text: string) => {
    if (!said.has(about)) problems.push({ page, text });
    said.add(about);
  };
  // Everyone's pages first: what's in the way of several is said once, as the first one's.
  for (const p of [...moving].sort((a, b) => Number(a.acl !== ACL_INTERNAL) - Number(b.acl !== ACL_INTERNAL))) {
    const dest = goes(p.path);
    if ("refused" in checkDestination(root, shown(dest), p.path)) {
      problems.push({ page: p, text: `\`${shown(p.path)}\` can't be written at \`${shown(dest)}\`: a page's path there is at most ${MOVE_TO_MAX} letters, digits, \`.\`, \`-\`, \`_\` and \`/\`. Move that page on its own first` });
      continue;
    }
    // From the knowledge root down: each folder on the way, then the page and its attachments' own.
    const parts = shown(dest).split("/");
    const ways = parts.slice(1).map((_, i) => posix.join(root, ...parts.slice(0, i + 1)));
    // What's in the way of `to` itself is about the path asked for; below it, about the page.
    const about = (path: string) => (req.to === path || req.to.startsWith(`${path}/`) ? null : p);
    for (const way of ways) {
      const e = entries.get(way);
      if (e && e.type !== "tree") say(about(way), way, `\`${shown(way)}\` on ${req.base} is a file, so nothing can go under it`);
    }
    for (const path of [dest, assetsDir(dest)]) if (entries.has(path)) say(p, path, `\`${shown(path)}${path === dest ? "" : "/"}\` already exists on ${req.base}`);
    if (req.local)
      for (const path of [...ways, dest, assetsDir(dest)]) {
        // Not listed, yet there: the disk takes this name for another it holds.
        const other = entries.has(path) ? null : sameOnDisk(req.repo.root, path);
        if (other) {
          const there = posix.join(posix.dirname(path), other);
          // Named only where a page anyone may see is there: the answer taints nothing. It can't go through unsaid, as the disk holds one of the two names.
          const known = visible.some((v) => v.acl === ACL_INTERNAL && (v.path === there || v.path.startsWith(`${there}/`)));
          say(about(path), path, `this disk takes ${known ? `\`${posix.basename(path)}\` and \`${other}\`` : "capitals and small letters"} for one name, ${known ? `and \`${shown(there)}\` is there: move to another name first, then to this one` : `so \`${shown(path)}\` can't be made on it: choose another name`}`);
          break;
        }
      }
  }
}

/** The name a directory lists for `path`, where the disk finds something there under another spelling (its capitals, say); else null. */
function sameOnDisk(repoRoot: string, path: string): string | null {
  let at;
  try {
    at = lstatSync(join(repoRoot, path), { throwIfNoEntry: false });
  } catch (err) {
    // Under a file there's nothing. That a file is there is said of the folder it stands for.
    if ((err as NodeJS.ErrnoException).code !== "ENOTDIR") throw err;
  }
  if (!at) return null;
  const names = readdirSync(join(repoRoot, posix.dirname(path)));
  const name = posix.basename(path);
  if (names.includes(name)) return null;
  return names.find((n) => lstatSync(join(repoRoot, posix.dirname(path), n), { throwIfNoEntry: false })?.ino === at.ino) ?? null;
}

/** What was shown, for a write to be held to: each page and attachment that moves and where, each page that links in, and each verified version that changes, by its blob. */
function digest(from: string, to: string, entries: ReadonlyMap<string, GitTreeEntry>, moving: readonly Page[], carried: readonly { path: string; sha: string }[], linking: readonly Page[], copies: readonly { page: Page; blob: string }[]): string {
  const of = (files: readonly { path: string }[]) => files.map((f) => [f.path, entries.get(f.path)!.sha]).sort(([a], [b]) => (a! < b! ? -1 : 1));
  return createHash("sha256").update(JSON.stringify([from, to, of(moving), of(carried), of(linking), copies.map((c) => [c.page.id, c.blob]).sort(([a], [b]) => (a! < b! ? -1 : 1))])).digest("hex");
}

/** The id of the repository's tree once `written` are set and `gone` are removed under the knowledge root. */
function treeAfter({ entries, above }: Listing, root: string, written: readonly FileChange[], gone: readonly string[]): string {
  const files = new Map([...entries].filter(([, e]) => e.type !== "tree").map(([p, e]) => [posix.relative(root, p), { mode: e.mode, sha: e.sha }]));
  for (const p of gone) files.delete(posix.relative(root, p));
  for (const c of written) if (!("delete" in c)) files.set(posix.relative(root, c.path), { mode: c.mode ?? "100644", sha: "blob" in c ? c.blob : gitBlobSha(c.bytes) });
  let sha = gitTreeOf(files);
  for (const level of [...above].reverse()) sha = gitTreeSha(level.entries.map((e) => ({ name: e.path, mode: e.mode, sha: e.path === level.next ? sha : e.sha })));
  return sha;
}

// Who owns the pages where they go.

const owns = (co: Codeowners, path: string, org: string, team: string) => {
  const own = resolveTeamOwner(co, path, org);
  return own.ok && own.team === team;
};

/**
 * The CODEOWNERS lines that keep `pages` with their teams where they go, to add at the file's end:
 * one for the folder, and one for each folder or page in it that's another team's. Worked out from
 * `pages`, which the reader may be told of. Read back after today's rules, they must give every one
 * its team, and take none of `others` from its own: every other page the reader can see, where it
 * will be, told of or not. Where the folder's line would, each page has one instead (one with a
 * name such a line can't write is refused by that name already).
 */
export function ownerLines(repo: Repo, to: string, pages: readonly { page: Page; to: string }[], others: readonly { page: Page; to: string }[]): string[] {
  const org = repo.config.github.org;
  const line = (path: string, team: string) => `/${path} @${org}/${team}`;
  const holds = (lines: readonly string[]) => {
    const co = { ...repo.codeowners, rules: [...repo.codeowners.rules, ...parseCodeowners(lines.join("\n")).rules] };
    return pages.every((m) => owns(co, m.to, org, m.page.owner_team)) && others.every((o) => owns(co, o.to, org, o.page.owner_team) || !owns(repo.codeowners, o.to, org, o.page.owner_team));
  };
  const lines: string[] = [];
  const cover = (dir: string, within: typeof pages, owner: string | null) => {
    const count = new Map<string, number>();
    for (const m of within) count.set(m.page.owner_team, (count.get(m.page.owner_team) ?? 0) + 1);
    // The team most of its pages are, its owner's on a tie: a line only where that isn't already so.
    const team = [...count].sort(([a, x], [b, y]) => y - x || Number(b === owner) - Number(a === owner) || (a < b ? -1 : 1))[0]![0];
    if (team !== owner) lines.push(line(`${dir}/`, team));
    const below = new Map<string, { page: Page; to: string }[]>();
    for (const m of within) {
      const rest = m.to.slice(dir.length + 1);
      if (!rest.includes("/")) {
        if (m.page.owner_team !== team) lines.push(line(m.to, m.page.owner_team));
      } else {
        const d = `${dir}/${rest.slice(0, rest.indexOf("/"))}`;
        below.set(d, [...(below.get(d) ?? []), m]);
      }
    }
    for (const [d, ms] of [...below].sort(([a], [b]) => (a < b ? -1 : 1))) if (ms.some((m) => m.page.owner_team !== team)) cover(d, ms, team);
  };
  if (!pages.length) return [];
  cover(to, pages, null);
  if (holds(lines)) return lines;
  return pages.filter((m) => !owns(repo.codeowners, m.to, org, m.page.owner_team)).map((m) => line(m.to, m.page.owner_team));
}

// Links a move doesn't follow, counted so the mover can look for them.

const URL_ATTRIBUTE = /[\s"'](?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

/** The `href`s and `src`s of the raw HTML in `body`, as CommonMark finds it: none in code. */
export function htmlUrls(body: string): string[] {
  // Two searches, not one for both in turn: that one scans to the end again from each tag.
  if (!/<[a-z]/i.test(body) || !/(?:href|src)\s*=/i.test(body)) return [];
  const out: string[] = [];
  const walker = new Parser().parse(body).walker();
  for (let e = walker.next(); e; e = walker.next())
    if (e.entering && (e.node.type === "html_inline" || e.node.type === "html_block"))
      for (const m of (e.node.literal ?? "").matchAll(URL_ATTRIBUTE)) out.push(readDestination(m[1] ?? m[2] ?? m[3] ?? "", true));
  return out;
}

const cleanRoute = (path: string) => posix.normalize(`/${path}`).replace(/^\/+|\/+$/g, "");
const decodedPath = (path: string) => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

interface MovedRoutes {
  /** Where a docs site serves each page that moves, and where it will, where that changes. */
  routes: ReadonlyMap<string, string>;
  /** Whether a relative link on `page` that names one of them still does from where `page` goes; null where it names none. */
  relative: (path: string, page: Page) => boolean | null;
}

function movedRoutes(repo: Repo, pages: readonly Page[], moves: ReadonlyMap<string, string>): MovedRoutes {
  const under = (path: string) => posix.relative(repo.config.knowledge_root, path);
  const routes = new Map<string, string>();
  for (const p of pages) {
    const to = moves.get(p.path);
    const was = pageRoute(under(p.path), p.slug, p.id);
    const now = to && pageRoute(under(to), p.slug, p.id);
    if (now && now !== was) routes.set(was, now);
  }
  const relative = (path: string, page: Page) => {
    const at = decodedPath(path);
    if (path.endsWith(".md") || at.startsWith("/")) return null;
    const own = pageRoute(under(page.path), page.slug, page.id);
    const next = pageRoute(under(moves.get(page.path) ?? page.path), page.slug, page.id);
    let named = false;
    // Read from the page's own URL, with and without a slash at its end.
    for (const [from, to] of [[posix.dirname(own), posix.dirname(next)], [own, next]] as const) {
      const now = routes.get(cleanRoute(posix.join(from, at)));
      if (now === undefined) continue;
      if (cleanRoute(posix.join(to, at)) === now) return true;
      named = true;
    }
    return named ? false : null;
  };
  return { routes, relative };
}

/**
 * `moves`, and for a page that moves, each of its relative links that names, by its route, a page
 * moving with it, and still will: right as written, where its path alone reads as a file that stays.
 */
function withRoutes(page: Page, body: string, moves: ReadonlyMap<string, string>, { routes, relative }: MovedRoutes): ReadonlyMap<string, string> {
  const to = moves.get(page.path);
  if (!to || !routes.size) return moves;
  const named = (path: string, from: string) => resolveLink(from, path).replace(/\/+$/, "");
  const out = new Map(moves);
  for (const d of pageLinks(body)) {
    const path = EXTERNAL.test(d) ? "" : linkPath(d);
    if (path && !out.has(named(path, page.path)) && relative(path, page)) out.set(named(path, page.path), named(path, to));
  }
  return out;
}

/**
 * How many links in `pages` name something that moves, or will name something else once their page
 * has, in a form a move doesn't rewrite: raw HTML, a docs site's URL or route, a GitHub URL. Told by
 * comparing paths alone, so a link to a page that isn't there counts as one to a page that is.
 */
function leftLinks(repo: Repo, pages: readonly Page[], bodyOf: (p: Page) => string, moves: ReadonlyMap<string, string>, moved: MovedRoutes): number {
  const { routes, relative } = moved;
  const site = repo.config.site_url ? new URL(repo.config.site_url) : null;
  const prefix = site?.pathname.replace(/\/+$/, "") ?? "";
  const served = (path: string) => (path === prefix || path.startsWith(`${prefix}/`)) && routes.has(cleanRoute(path.slice(prefix.length)));
  const github = repo.config.github.repo ? new RegExp(`^/${repo.config.github.repo.replace(/[.]/g, "\\.")}/(?:blob|tree|edit|raw|blame)/(.+)$`, "i") : null;
  const named = (dest: string) => {
    let url: URL;
    try {
      url = new URL(dest.startsWith("//") ? `https:${dest}` : dest);
    } catch {
      return false;
    }
    if (site && url.host === site.host && served(decodedPath(url.pathname))) return true;
    // A branch's name may hold slashes, so any tail of the path may be the file's.
    const tail = url.hostname === "github.com" ? github?.exec(decodedPath(url.pathname))?.[1]?.split("/") : undefined;
    return Boolean(tail?.some((_, i) => i > 0 && moves.has(cleanRoute(tail.slice(i).join("/")))));
  };
  // A route that won't lead where it did: from the site's root, or a relative one its page doesn't move with.
  const broken = (path: string, page: Page) => (!path.endsWith(".md") && decodedPath(path).startsWith("/") ? served(decodedPath(path)) : relative(path, page) === false);
  let left = 0;
  for (const p of pages) {
    const body = bodyOf(p);
    const to = moves.get(p.path) ?? p.path;
    const follows = (path: string, from: string) => resolveLink(from, path).replace(/\/+$/, "");
    const rewritten = withRoutes(p, body, moves, moved);
    for (const d of pageLinks(body)) {
      if (EXTERNAL.test(d) ? named(d) : linkPath(d) && !rewritten.has(follows(linkPath(d), p.path)) && broken(linkPath(d), p)) left++;
    }
    for (const d of htmlUrls(body)) {
      const path = EXTERNAL.test(d) ? "" : linkPath(d);
      const was = follows(path, p.path);
      if (path ? (follows(path, to) !== (moves.get(was) ?? was) && relative(path, p) !== true) || broken(path, p) : named(d)) left++;
    }
  }
  return left;
}
