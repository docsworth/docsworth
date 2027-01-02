import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { z } from "zod";
import { assetsDir, type AttachmentType, MAX_ATTACHMENT_BYTES, typeOfPath } from "./attachments.js";
import { type Confluence, each, NoAnswer } from "./confluence.js";
import { MAX_PAGE_BYTES } from "./draft-taken.js";
import { asAttachment, attachmentName, ImportError, linkable, namer, nfc, type Pick, picker, relativeTo, stemFor } from "./import-pages.js";
import { tinyPage } from "./mirror-view.js";
import { headingIds, headingsIn, headingsOf, type Names, writePage } from "./page-markdown.js";
import { anchorKey, decoded, type Doc, fragment, nameOf, plainly, readStorage, type Ref } from "./storage-blocks.js";
import { printing } from "./storage-format.js";

// A Confluence space as draft pages, in two steps. `readSpace` asks Confluence for everything that's
// needed and nothing more: the page tree, the restrictions of what's picked and of all above it, then
// the text of the pages that are open, then the people, pages elsewhere and files those name.
// `convertSpace` makes pages of it, with no network and no disk but the files already fetched.
//
// A page is open only where Confluence says so, of it and of everything above it. Any other answer, or
// none, leaves it out, and its text is never asked for. That's asked again of every page once all of them
// have been read, since reading a space takes minutes.
//
// And what isn't proved open isn't named. The conversion says a title or a file's name only of what was
// proved, or is in the repo; anything else is `a page in Confluence`. So is every page of another space: a
// space can be a few people's, and no page of it says so. No address of the site is copied from a
// page, since one can have a title in it in more forms than anyone can list: each is read for what it's of,
// and written again from a number or a key, or not at all. Only its author's own words are kept as they are.

/** Something in a space's page tree: a page, or a folder, whiteboard, database or Smart Link. */
export interface TreeNode {
  id: string;
  type: string;
  title: string;
  parent: string | null;
  parentType: string | null;
  current: boolean;
  live: boolean;
  position: number;
  /** The titles from the top to it. */
  trail: string[];
}
interface OpenPage {
  node: TreeNode;
  doc: Doc;
  labels: string[];
  files: Map<string, SpaceFile>;
}
interface SpaceFile {
  id: string;
  title: string;
  mediaType: string;
  size: number;
  /** Once it's been looked at: what it is and where it's kept, or why it isn't taken. Undefined where no page shows or links it. */
  taken?: { type: AttachmentType; read: () => Buffer } | { refused: string };
}
export interface Space {
  key: string;
  name: string;
  /** The site's address, where links to pages that didn't come in go: `https://acme.atlassian.net/wiki`. */
  web: string;
  /** Hosts a link to the site can name. */
  hosts: Set<string>;
  /** What its pages can call it, in lower case: its key, and the alias it has now. */
  keys: Set<string>;
  /** The page tree as it was first, which says where pages go; and as it was once everything had been read. */
  nodes: Map<string, TreeNode>;
  later: Map<string, TreeNode>;
  /** What's in the space beside its pages and all they're under: a folder with no page in it, a blog post. */
  beside: Map<string, TreeNode>;
  pages: OpenPage[];
  /** What was proved open once everything had been read, by id: the only things of Confluence that the import names. */
  open: Set<string>;
  /** Pages the repo had when this was read. */
  there: TreeNode[];
  left: { from: string; reason: string }[];
  users: Map<string, string>;
  /** People the pages mention whom Confluence gave no name for. */
  unnamed: number;
  /** Pages of other spaces by `elsewhere(space, title)`. */
  others: Map<string, string>;
  notPicked: number;
  under: ((trail: readonly string[]) => boolean) | null;
  /** Removes the files fetched. */
  dispose: () => void;
}

/** How many requests are open at once. */
const AT_ONCE = 6;
/** Ids go in request paths and in file names: digits, or nothing is asked. */
const Id = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,20}$/));
/** What something is under: null at the top. Where it isn't said at all, the answer is no use: what's above it couldn't be asked about. */
const Parent = { parentId: Id.nullable(), parentType: z.string().nullish(), position: z.number().nullish() };
const SpaceShape = z.object({ id: Id, key: z.string(), currentActiveAlias: z.string().nullish(), name: z.string(), _links: z.object({ base: z.string().optional() }).optional() });
const Spaces = z.object({ results: z.array(SpaceShape), _links: z.object({ base: z.string().optional() }).optional() });
const ListedPage = z.object({ id: Id, title: z.string(), status: z.string(), subtype: z.string().nullish(), ...Parent });
const Other = z.object({ id: Id, title: z.string(), status: z.string().optional(), spaceId: Id.nullish(), ...Parent });
const Post = Other.extend({ parentId: z.unknown().optional().transform(() => null) });
const Labels = z.object({ results: z.array(z.object({ name: z.string(), prefix: z.string().optional() })), meta: z.object({ hasMore: z.boolean().optional() }).optional() });
const PageShape = z.object({ id: Id, status: z.string(), subtype: z.string().nullish(), body: z.object({ storage: z.object({ value: z.string() }) }), labels: Labels.optional() });
const Found = z.object({ content: z.object({ id: Id, type: z.string(), title: z.string(), ancestors: z.array(z.object({ id: Id.optional(), title: z.string().optional() })).optional() }) });
const FileShape = z.object({ id: z.string().regex(/^(?:att)?\d{1,20}$/), title: z.string(), mediaType: z.string().nullish(), fileSize: z.number().nullish() });
const Users = z.object({ results: z.array(z.object({ accountId: z.string().nullish(), displayName: z.string().nullish(), publicName: z.string().nullish() })) });
const State = z.object({ state: z.string() });
const Holders = z.object({ results: z.array(z.unknown()), size: z.number().optional() });
const Restrictions = z.object({ restrictions: z.object({ user: Holders, group: Holders }) });

/** What each type is called in the tree, and where the API has it. Another type's name isn't known here, so its restrictions can't be either. */
const KINDS = new Map([
  ["page", { path: "pages", is: "a page" }],
  ["folder", { path: "folders", is: "a folder" }],
  ["whiteboard", { path: "whiteboards", is: "a whiteboard" }],
  ["database", { path: "databases", is: "a database" }],
  ["embed", { path: "embeds", is: "a Smart Link" }],
  ["blogpost", { path: "blogposts", is: "a blog post" }],
]);

/** What a Confluence space's key looks like; a personal one starts with `~`. */
export const SPACE_KEY = /^~?[A-Za-z0-9._:-]{1,255}$/;
const elsewhere = (space: string, title: string) => `${space.toLowerCase()}\0${nfc(title).toLowerCase()}`;

export async function readSpace(client: Confluence, key: string, pick: Pick, known: ReadonlySet<string>, say: (line: string) => void = () => {}): Promise<Space> {
  const dir = { made: null as string | null };
  const dispose = () => {
    if (dir.made) rmSync(dir.made, { recursive: true, force: true });
    dir.made = null;
  };
  try {
    return await readTree(client, key, pick, known, say, dir, dispose);
  } catch (err) {
    dispose();
    throw err instanceof NoAnswer ? new ImportError(`${err.message}: nothing was imported`) : err;
  }
}

async function readTree(client: Confluence, key: string, pick: Pick, known: ReadonlySet<string>, say: (line: string) => void, dir: { made: string | null }, dispose: () => void): Promise<Space> {
  const spaces = await client.get(`/wiki/api/v2/spaces?keys=${encodeURIComponent(key)}`, Spaces);
  const found = spaces.results.find((s) => s.key.toLowerCase() === key.toLowerCase());
  if (!found) throw new ImportError(`no space \`${key}\` that these credentials can see. Check the key, the part after /spaces/ in a page's address; an API token that has expired sees no space either`);
  // A scoped token's address isn't one a page has: the site has to say its own.
  const web = webAddress(spaces._links?.base) ?? client.web;
  if (new URL(web).host === "api.atlassian.com") throw new ImportError("Confluence didn't say what its site's address is, which links need: set CONFLUENCE_BASE_URL to it, like https://acme.atlassian.net");
  const space: Space = {
    key: found.key,
    name: found.name,
    web,
    hosts: new Set([web, client.web].map((a) => new URL(a).host)),
    keys: new Set([found.key, found.currentActiveAlias ?? found.key].map((k) => k.toLowerCase())),
    nodes: new Map(),
    later: new Map(),
    beside: new Map(),
    pages: [],
    open: new Set(),
    there: [],
    left: [],
    users: new Map(),
    unnamed: 0,
    others: new Map(),
    notPicked: 0,
    under: null,
    dispose,
  };
  const { nodes, left } = space;

  const outage = new Set<string>();
  for (const n of await readNodes(client, found.id, outage)) nodes.set(n.id, n);
  for (const n of nodes.values()) n.trail = trailOf(n, nodes);

  // What's in the space and isn't a page: named, by a search, since only a page's parents are known so far.
  const others: { type: string; trail: string[] }[] = [];
  try {
    const cql = `space="${found.key}" and type in (folder,whiteboard,database,embed,blogpost)`;
    for (const { content: c } of await client.list(`/wiki/rest/api/search?limit=100&expand=content.ancestors&cql=${encodeURIComponent(cql)}`, Found)) {
      // Where what it's under isn't said, it's under something unknown.
      const parent = c.ancestors ? (c.ancestors.length ? (c.ancestors.at(-1)!.id ?? "?") : null) : "?";
      if (!nodes.has(c.id)) space.beside.set(c.id, nodeOf({ id: c.id, title: c.title, parentId: parent }, c.type, true, false));
      others.push({ type: c.type, trail: nodes.get(c.id)?.trail ?? [...(c.ancestors ?? []).map((a) => shownName(a.title ?? "?")), shownName(c.title)] });
    }
  } catch (err) {
    if (!(err instanceof NoAnswer)) throw err;
    left.push({ from: found.name, reason: `its folders, whiteboards, databases, Smart Links and blog posts couldn't be listed, so none it holds is named here: Confluence ${err.why}` });
  }

  const pages = [...nodes.values()].filter((n) => n.type === "page");
  const { picked, under } = picker([...[...nodes.values()].map((n) => n.trail), ...others.map((o) => o.trail)], pick, `space ${found.key}`);
  space.under = under;
  const wanted = pages.filter((n) => picked(n.trail));
  space.notPicked = pages.length - wanted.length;
  for (const o of others) if (picked(o.trail) && !(o.type === "folder" && wanted.some((n) => startsWith(n.trail, o.trail)))) left.push({ from: o.trail.join("/"), reason: NOT_PAGES.get(o.type) ?? `${o.type}, which isn't a page` });

  const candidates: TreeNode[] = [];
  for (const n of wanted) {
    const from = n.trail.join("/");
    if (known.has(n.id)) space.there.push(n);
    else if (!n.current) left.push({ from, reason: "archived in Confluence" });
    else if (n.live) left.push({ from, reason: "a live doc, which import doesn't take: turn it into a page in Confluence, then import again" });
    else candidates.push(n);
  }
  say(`${pages.length} pages in ${found.name} (${found.key}), ${candidates.length} to look at`);

  const judged = await judge(client, candidates, nodes, outage);
  const open = candidates.filter((n) => {
    const reason = judged.get(n)!;
    if (reason) left.push({ from: n.trail.join("/"), reason });
    return !reason;
  });

  let done = 0;
  const read = await each(open, AT_ONCE, async (node): Promise<OpenPage | null> => {
    const from = node.trail.join("/");
    try {
      const p = await client.get(`/wiki/api/v2/pages/${node.id}?body-format=storage&include-labels=true`, PageShape);
      if (++done % 100 === 0) say(`${done} of ${open.length} pages read`);
      if (p.id !== node.id || p.status !== "current" || p.subtype === "live") {
        left.push({ from, reason: "it changed in Confluence while it was read: import again" });
        return null;
      }
      const labels = p.labels && !p.labels.meta?.hasMore ? p.labels.results : await client.list(`/wiki/api/v2/pages/${node.id}/labels?limit=250`, Labels.shape.results.element);
      const files = await client.list(`/wiki/api/v2/pages/${node.id}/attachments?limit=250&status=current`, FileShape);
      return {
        node,
        doc: readStorage(p.body.storage.value),
        // `my:` labels are one person's own.
        labels: [...new Set(labels.filter((l) => l.prefix !== "my").map((l) => shownName(l.name)).filter(Boolean))],
        files: new Map(files.map((f) => [nfc(f.title), { id: f.id, title: f.title, mediaType: f.mediaType ?? "", size: f.fileSize ?? 0 }])),
      };
    } catch (err) {
      if (err instanceof RangeError) left.push({ from, reason: "its text is more than import can read" });
      else left.push({ from, reason: `it couldn't be read: Confluence ${unanswered(err, outage, node.id)}` });
      return null;
    }
  });
  space.pages = read.filter((p) => p !== null);

  await readUsers(client, space, outage);
  await readOthers(client, space, outage);
  await readFiles(client, space, say, () => (dir.made ??= mkdtempSync(join(tmpdir(), "docsworth-import-"))), outage);

  // Once more, of the tree as it is now: a page restricted since, or moved, doesn't come in. And everything
  // that's linked, or whose files are shown: what isn't proved open isn't named.
  if (!space.pages.length) return space;
  say("checking restrictions once more");
  const now = new Map((await readNodes(client, found.id, outage)).map((n) => [n.id, n]));
  space.later = now;
  const find = pageFinder(space);
  const linked = new Set<string>();
  for (const p of space.pages) for (const r of p.doc.refs) if (linked.size < MAX_ASKED) for (const id of targetsOf(r, space, find)) linked.add(id);
  const asked = new Set([...space.pages.map((p) => p.node.id), ...linked]);
  // What isn't a page is asked for again too: the search said where it was, and that can be a while ago.
  const all = new Map(now);
  await climb(client, found.id, [...asked].flatMap((id) => (!now.has(id) && space.beside.has(id) ? [[id, space.beside.get(id)!.type] as const] : [])), all, outage);
  const again = await judge(client, [...asked].flatMap((id) => all.get(id) ?? []), all, outage);
  for (const [n, reason] of again) if (!reason && (now.has(n.id) || n.current)) space.open.add(n.id);
  space.later = all;
  space.pages = space.pages.filter(({ node }) => {
    const n = now.get(node.id);
    const reason = !n || !n.current || n.live ? "it's gone or has changed" : (again.get(n) ?? (placeOf(n, now) === placeOf(node, nodes) ? null : "it was moved"));
    if (!reason) return true;
    left.push({ from: node.trail.join("/"), reason: `${reason}, since the import started: import again` });
    return false;
  });
  return space;
}

/** Where a node is in the tree: all it's under, by id. */
function placeOf(node: TreeNode, nodes: ReadonlyMap<string, TreeNode>): string {
  const chain = chainOf(node, nodes);
  return typeof chain === "string" ? chain : chain.map((n) => n.id).join("/");
}

/** Everything in a space's page tree that a page is, or is under, each with its trail. A page names what it's under, so whatever isn't a page is asked for by that. */
async function readNodes(client: Confluence, spaceId: string, outage: Set<string>): Promise<TreeNode[]> {
  const nodes = new Map<string, TreeNode>();
  for (const p of await client.list(`/wiki/api/v2/spaces/${spaceId}/pages?limit=250&status=current&status=archived`, ListedPage)) nodes.set(p.id, nodeOf(p, "page", p.status === "current", p.subtype === "live"));
  const above = () => [...nodes.values()].flatMap((n) => (n.parent && !nodes.has(n.parent) ? [[n.parent, n.parentType ?? "page"] as const] : []));
  await climb(client, spaceId, above(), nodes, outage);
  for (const n of nodes.values()) n.trail = trailOf(n, nodes);
  return [...nodes.values()];
}

/** Asks for what isn't in `nodes` yet, each by its id and type, and for all it's under, and puts it there. What's in another space now isn't this one's to say anything of, so it's as one that can't be seen. */
async function climb(client: Confluence, spaceId: string, some: readonly (readonly [id: string, type: string])[], nodes: Map<string, TreeNode>, outage: Set<string>): Promise<void> {
  const asked = new Set<string>();
  let next = new Map(some);
  // A level up each time: what's left past the limit is read as something that can't be seen.
  for (let level = 0; level < MAX_TREE && next.size; level++) {
    const above = new Map<string, string>();
    await each([...next], AT_ONCE, async ([id, type]) => {
      asked.add(id);
      const kind = KINDS.get(type);
      if (!kind) return;
      try {
        // A blog post is under nothing, and doesn't say so.
        const n = await client.get(`/wiki/api/v2/${kind.path}/${id}`, type === "blogpost" ? Post : Other);
        if (n.id !== id || n.spaceId !== spaceId) return;
        const node = nodeOf(n, type, (n.status ?? "current") === "current", false);
        nodes.set(id, node);
        if (node.parent && !nodes.has(node.parent) && !asked.has(node.parent)) above.set(node.parent, node.parentType ?? "page");
      } catch (err) {
        unanswered(err, outage, id);
      }
    });
    next = above;
  }
}

/** Why each of `some` can't come in, by its own restrictions and those of all it's under, which hold for it too; null where it's open. */
async function judge(client: Confluence, some: readonly TreeNode[], nodes: ReadonlyMap<string, TreeNode>, outage: Set<string>): Promise<Map<TreeNode, string | null>> {
  const chains = new Map(some.map((n) => [n, chainOf(n, nodes)]));
  const toAsk = new Map([...chains.values()].flatMap((c) => (typeof c === "string" ? [] : c.map((n) => [n.id, n] as const))));
  const states = new Map<string, Restriction>();
  await each([...toAsk.values()], AT_ONCE, async (n) => states.set(n.id, await restrictionOf(client, n, outage)));
  return new Map(
    [...chains].map(([n, chain]) => {
      if (typeof chain === "string") return [n, chain];
      // The nearest first: the page itself, then what it's under.
      const shut = chain.find((a) => states.get(a.id) !== "open");
      if (!shut) return [n, null];
      const restricted = states.get(shut.id) === "restricted";
      if (shut === n) return [n, restricted ? "it has read restrictions" : "its restrictions couldn't be read, so it's taken as restricted"];
      const what = KINDS.get(shut.type)?.is ?? shut.type;
      const at = `(${shut.trail.join("/")})`;
      return [n, restricted ? `it's under ${what} with read restrictions ${at}` : `the restrictions of ${what} it's under couldn't be read ${at}, so it's taken as restricted`];
    }),
  );
}

/** How many things Confluence can fail to answer for, after every try, before it's down and not one of them broken. */
const MAX_UNANSWERED = 10;
/** What a `NoAnswer` about `id` says; anything else is thrown. Past `MAX_UNANSWERED` things with no answer at all, it stops the import: half a space would be worse than none. */
function unanswered(err: unknown, outage: Set<string>, id: string): string {
  if (!(err instanceof NoAnswer)) throw err;
  if (err.status === 0 || err.status === 429 || err.status >= 500) outage.add(id);
  if (outage.size > MAX_UNANSWERED) throw new ImportError(`Confluence keeps failing (it ${err.why}): nothing was imported. Try again later`);
  return err.why;
}

const NOT_PAGES = new Map([
  ["folder", "a folder with no page in it that import takes"],
  ["whiteboard", "a whiteboard, which import doesn't take"],
  ["database", "a database, which import doesn't take"],
  ["embed", "a Smart Link, which import doesn't take"],
  ["blogpost", "a blog post, which import doesn't take"],
]);

const startsWith = (trail: readonly string[], start: readonly string[]) => start.length <= trail.length && start.every((s, i) => trail[i] === s);

/** An answer, or null where there's none to use. Anything else that goes wrong stops the import, and so do too many of these, where `outage` counts them. */
async function orNull<T>(asked: Promise<T>, outage?: Set<string>, id = ""): Promise<T | null> {
  try {
    return await asked;
  } catch (err) {
    if (outage) unanswered(err, outage, id);
    else if (!(err instanceof NoAnswer)) throw err;
    return null;
  }
}

function nodeOf(n: Omit<z.infer<typeof Other>, "status" | "spaceId">, type: string, current: boolean, live: boolean): TreeNode {
  return { id: n.id, type, title: shownName(n.title) || "Untitled", parent: n.parentId ?? null, parentType: n.parentType ?? null, current, live, position: n.position ?? 0, trail: [] };
}

/** A name as it's written: on one line, and with nothing in it that a terminal would act on. */
const shownName = (s: string) => printing(s).replace(/\s+/g, " ").trim();

/** How deep a page can be. Each page's place is written out for it, so this bounds the work. */
const MAX_TREE = 100;

/** A node and all it's under, itself first; or why that can't be told. */
function chainOf(node: TreeNode, nodes: ReadonlyMap<string, TreeNode>): TreeNode[] | string {
  const chain = [node];
  const seen = new Set([node.id]);
  for (let n = node; n.parent; ) {
    const parent = nodes.get(n.parent);
    if (!parent || seen.has(parent.id)) return "it's under something these credentials can't read, so whether it's restricted can't be told";
    if (chain.length >= MAX_TREE) return `it's more than ${MAX_TREE} levels down`;
    seen.add(parent.id);
    chain.push(parent);
    n = parent;
  }
  return chain;
}

/** The titles down to a node, from as far up as is known, and no more than `MAX_TREE`. */
function trailOf(node: TreeNode, nodes: ReadonlyMap<string, TreeNode>): string[] {
  const trail: string[] = [];
  const seen = new Set<string>();
  for (let n: TreeNode | undefined = node; n && !seen.has(n.id) && trail.length < MAX_TREE; n = n.parent ? nodes.get(n.parent) : undefined) {
    seen.add(n.id);
    trail.unshift(n.title);
  }
  return trail;
}

/**
 * Whether a node itself is restricted: v2's answer, or, where it gives none, the older one's, which v2
 * replaces and not every site's v2 has. Open is only ever what one of them says in so many words.
 */
type Restriction = "open" | "restricted" | "unread";
async function restrictionOf(client: Confluence, node: TreeNode, outage: Set<string>): Promise<Restriction> {
  const kind = KINDS.get(node.type);
  if (!kind) return "unread";
  if (node.type !== "embed") {
    const now = await orNull(client.get(`/wiki/api/v2/${kind.path}/${node.id}/restriction-state`, State, { attempts: 1 }));
    if (now) return now.state === "OPEN" || now.state === "EDIT_RESTRICTED" ? "open" : now.state === "VIEW_RESTRICTED" ? "restricted" : "unread";
  }
  let then: z.infer<typeof Restrictions>;
  try {
    then = await client.get(`/wiki/rest/api/content/${node.id}/restriction/byOperation/read`, Restrictions);
  } catch (err) {
    unanswered(err, outage, node.id);
    return "unread";
  }
  const { user, group } = then.restrictions;
  return user.results.length || group.results.length || user.size || group.size ? "restricted" : "open";
}

/** Names for the people the pages mention, a hundred at a time. One Confluence doesn't know has none. */
async function readUsers(client: Confluence, space: Space, outage: Set<string>): Promise<void> {
  const ids = [...new Set(space.pages.flatMap((p) => [...p.doc.users]))].filter((id) => /^[\w:.-]{1,200}$/.test(id));
  const chunks = Array.from({ length: Math.ceil(ids.length / 100) }, (_, i) => ids.slice(i * 100, i * 100 + 100));
  await each(chunks, AT_ONCE, async (some) => {
    const answer = await orNull(client.get(`/wiki/rest/api/user/bulk?${some.map((id) => `accountId=${encodeURIComponent(id)}`).join("&")}`, Users), outage, some[0]!);
    for (const u of answer?.results ?? []) {
      const name = shownName(u.displayName || u.publicName || "");
      if (u.accountId && name) space.users.set(u.accountId, name);
    }
  });
  space.unnamed = new Set(space.pages.flatMap((p) => [...p.doc.users])).size - space.users.size;
}

/** The ids of pages in other spaces that the pages link by title: for a link by number, and since an earlier import can have brought them in. */
async function readOthers(client: Confluence, space: Space, outage: Set<string>): Promise<void> {
  const wanted = new Map<string, { space: string; title: string }>();
  for (const p of space.pages)
    for (const r of p.doc.refs) {
      const page = "page" in r ? r.page : "url" in r ? addressed(r.url, space)?.page : undefined;
      if (wanted.size >= MAX_ASKED || !page || !("title" in page) || page.title.length > MAX_TITLE || !page.space || space.keys.has(page.space.toLowerCase()) || !SPACE_KEY.test(page.space)) continue;
      wanted.set(elsewhere(page.space, page.title), { space: page.space, title: page.title });
    }
  const keys = [...new Set([...wanted.values()].map((w) => w.space))];
  const ids = new Map<string, string>();
  await each(keys, AT_ONCE, async (key) => {
    const s = await orNull(client.get(`/wiki/api/v2/spaces?keys=${encodeURIComponent(key)}`, Spaces), outage, `space ${key}`);
    for (const r of s?.results ?? []) if (r.key.toLowerCase() === key.toLowerCase()) ids.set(key.toLowerCase(), r.id);
  });
  const Titled = z.object({ results: z.array(z.object({ id: Id, title: z.string() })) });
  await each([...wanted], AT_ONCE, async ([at, w]) => {
    const id = ids.get(w.space.toLowerCase());
    const answer = id && (await orNull(client.get(`/wiki/api/v2/pages?space-id=${id}&status=current&limit=2&title=${encodeURIComponent(w.title)}`, Titled), outage, at));
    if (answer && answer.results.length === 1) space.others.set(at, answer.results[0]!.id);
  });
}

/** The page whose attachment `ref` names: its own, or another this import brings in. Never one of a page that it doesn't. */
function ownerOf(ref: Extract<Ref, { file: string }>, page: OpenPage, open: ReadonlyMap<string, OpenPage>, find: PageFinder): OpenPage | undefined {
  return ref.on ? open.get(find(ref.on) ?? "") : page;
}

const TAKEN_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "application/pdf"]);

/** Fetches the files the pages show or link, one at a time each, and keeps those an import can take. */
async function readFiles(client: Confluence, space: Space, say: (line: string) => void, dirOf: () => string, outage: Set<string>): Promise<void> {
  const find = pageFinder(space);
  const open = new Map(space.pages.map((p) => [p.node.id, p]));
  const wanted = new Map<SpaceFile, OpenPage>();
  for (const page of space.pages)
    for (const r of page.doc.refs) {
      const named = fileNamed(r, space);
      const owner = named && ownerOf(named, page, open, find);
      const file = owner?.files.get(nfc(named!.file));
      if (owner && file) wanted.set(file, owner);
    }
  if (wanted.size) say(`${wanted.size} files to look at`);
  let kept = 0;
  await each([...wanted], AT_ONCE, async ([file, owner]) => {
    file.taken = await fetched(client, file, owner.node.id, () => join(dirOf(), String(++kept)), outage);
  });
}

async function fetched(client: Confluence, file: SpaceFile, page: string, place: () => string, outage: Set<string>): Promise<NonNullable<SpaceFile["taken"]>> {
  const big = { refused: `is over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB` };
  if (file.size > MAX_ATTACHMENT_BYTES) return big;
  // By what Confluence says it is, or its name where that says nothing: its bytes have the last word.
  const told = file.mediaType.toLowerCase().split(";")[0]!.trim();
  if (!TAKEN_TYPES.has(told) && !((told === "" || told === "application/octet-stream") && typeOfPath(file.title))) return { refused: "isn't a PNG, JPEG, GIF, WebP or PDF" };
  let bytes: Buffer | null;
  try {
    bytes = await client.download(page, file.id, MAX_ATTACHMENT_BYTES);
  } catch (err) {
    return { refused: `couldn't be fetched: Confluence ${unanswered(err, outage, file.id)}` };
  }
  if (!bytes) return big;
  const checked = asAttachment(bytes);
  if ("refused" in checked) return checked;
  // On disk until it's written: a space's pictures can be more than memory holds.
  const at = place();
  writeFileSync(at, checked.bytes, { mode: 0o600, flag: "wx" });
  return { type: checked.type, read: () => readFileSync(at) };
}

type PageName = { id: string } | { title: string; space?: string };
/** Finds a page by what names it. `all` has every one the name can be of: a title can have gone from one page to another while the space was read. */
type PageFinder = ((page: PageName) => string | undefined) & { all: (page: PageName) => string[]; titled: (title: string, type?: string) => string[] };
/** One of this space is found by its title, which is one page's there: one that isn't proved open before one that is, a current one before an archived one. */
function pageFinder(space: Space): PageFinder {
  const byTitle = new Map<string, TreeNode[]>();
  for (const tree of [space.nodes, space.later, space.beside])
    for (const n of tree.values()) {
      const key = nfc(n.title).toLowerCase();
      if (!byTitle.get(key)?.push(n)) byTitle.set(key, [n]);
    }
  const found = new Map<string, string[]>(); // a page can name the same title very many times
  const titled = (title: string, type = ""): string[] => {
    const key = shownName(nfc(title)).toLowerCase();
    let ids = found.get(`${type}\0${key}`);
    if (!ids) {
      const named = (byTitle.get(key) ?? []).filter((n) => !type || n.type === type).sort((a, b) => Number(b.current) - Number(a.current));
      // An archived page can have a current one's title, and a link is to the current one: where that's the same one as the space was read and after.
      const now = type === "page" ? named.filter((n) => n.current) : [];
      ids = now.length === 2 && now[0]!.id === now[1]!.id ? [now[0]!.id] : [...new Set(named.map((n) => n.id))];
      found.set(`${type}\0${key}`, ids);
    }
    return ids;
  };
  const all = (page: PageName): string[] => {
    // A number, or nothing: it goes in a request's path, and in an address.
    if ("id" in page) return /^\d{1,20}$/.test(page.id) ? [page.id.replace(/^0+(?=\d)/, "")] : [];
    if (page.space && !space.keys.has(page.space.toLowerCase())) return [space.others.get(elsewhere(page.space, page.title)) ?? []].flat();
    return titled(page.title, "page");
  };
  return Object.assign((page: PageName) => {
    const ids = all(page);
    // Before anything's been proved, all are alike.
    return (space.open.size ? ids.find((id) => !space.open.has(id)) : undefined) ?? ids[0];
  }, { all, titled });
}

/** How many things a space's pages can link that are asked about: past that, one isn't named. */
const MAX_ASKED = 5000;
/** How long a title can be in Confluence. */
const MAX_TITLE = 255;

/** Everything a link, an image or a card can be of, by id: what's asked about before any of it is named. */
function targetsOf(r: Ref, space: Space, find: PageFinder): string[] {
  if ("card" in r) return find.titled(r.card);
  // A title can be many posts', and which day's isn't known here: then it's none of them.
  if ("blog" in r) {
    const posts = !r.space || space.keys.has(r.space.toLowerCase()) ? find.titled(r.blog, "blogpost") : [];
    return posts.length === 1 ? posts : [];
  }
  const page = fileNamed(r, space)?.on ?? ("page" in r ? r.page : "url" in r ? addressed(r.url, space)?.page : undefined);
  return page ? find.all(page) : [];
}

/** `base` where it's an address to write links with, without its last `/`. */
function webAddress(base: string | undefined): string | undefined {
  if (!base || !URL.canParse(base)) return undefined;
  const { protocol, origin, pathname } = new URL(base);
  return /^https?:$/.test(protocol) ? `${origin}${pathname.replace(/\/$/, "")}` : undefined;
}

// The conversion.

/** What the repo has already: page ids, page paths, and the page each Confluence id came in as. Paths are the repo's. */
export interface KnownPages {
  ids: ReadonlySet<string>;
  paths: ReadonlySet<string>;
  confluence: ReadonlyMap<string, KnownPage>;
}
export interface KnownPage {
  path: string;
  /** Its title, where whoever can read the pages coming in can read it too. */
  title: string | null;
  /** Its text. */
  text: () => string;
}
export interface ConfluencePage {
  path: string;
  id: string;
  title: string;
  confluenceId: string;
  labels: string[];
  body: string;
  /** Its place in the space: its parents' titles and its own. */
  from: string;
  attachments: { path: string; read: () => Buffer }[];
}
export interface ConfluenceConversion {
  pages: ConfluencePage[];
  skipped: { from: string; path: string }[];
  left: { from: string; reason: string }[];
  linksLeft: { path: string; link: string; why: string }[];
  /** Links that still go to Confluence, by page. */
  confluenceLinks: { path: string; urls: string[] }[];
  /** Macros that came over as something else, and on how many pages. */
  macros: { name: string; pages: number; how: string }[];
  /** Pages whose text doesn't read back as it was written. */
  differs: string[];
  /** How many people the pages mention that Confluence gave no name for: the text says `@someone`. */
  unnamed: number;
  notPicked: number;
}

const HOW = { text: "its text is kept", named: "the page says it isn't imported", nothing: "left out: the page view lists a page's headings itself", listed: "a list of the child pages that are in the repo" } as const;

/** The space's pages under `base` (from the repo's top), beside those the repo has. */
export function convertSpace(space: Space, base: string, known: KnownPages): ConfluenceConversion {
  // A page that can't be written is found by writing it, and then no other may link to it.
  const unfit = new Map<string, string>();
  for (;;) {
    const before = unfit.size;
    const r = convertOnce(space, base, known, unfit);
    if (unfit.size === before) return r;
  }
}

/** What a page's text says where a title, an address or a file's name isn't for everyone who reads it, or it isn't known to be. */
const SOME_PAGE = "a page in Confluence";
const SOME_ADDRESS = "a Confluence address";
const SOME_FILE = "a file";
const REPO_PAGE = "a page";

/** One conversion, but for the pages in `unfit`, by id, each with why; those found here are added to it. */
function convertOnce(space: Space, base: string, known: KnownPages, unfit: Map<string, string>): ConfluenceConversion {
  const out: ConfluenceConversion = { pages: [], skipped: [], left: [...space.left], linksLeft: [], confluenceLinks: [], macros: [], differs: [], unnamed: space.unnamed, notPicked: space.notPicked };
  const { nodes } = space;
  const coming = space.pages.filter((p) => {
    const from = p.node.trail.join("/");
    const there = known.confluence.get(p.node.id);
    const why = unfit.get(p.node.id);
    if (there) out.skipped.push({ from, path: there.path }); // it came in since the space was read
    else if (why) out.left.push({ from, reason: why });
    else return true;
    return false;
  });
  for (const n of space.there) {
    const there = known.confluence.get(n.id);
    if (there) out.skipped.push({ from: n.trail.join("/"), path: there.path });
    else out.left.push({ from: n.trail.join("/"), reason: "it was in the repo when the import started, and isn't now: import again" });
  }

  const { paths, idOf } = place(coming, space, base, known);
  const find = pageFinder(space);
  const byId = new Map(coming.map((p) => [p.node.id, p]));
  /** Each page's own pages that are in the repo, in the order Confluence has them, each by the title it has there. */
  const childrenOf = new Map<string, { title: string; path: string; position: number }[]>();
  for (const n of nodes.values()) {
    const there = known.confluence.get(n.id);
    const title = byId.has(n.id) ? n.title : there?.title;
    const path = paths.get(n.id) ?? there?.path;
    if (!title || !path || !n.parent || !linkable(path)) continue;
    const child = { title, path, position: n.position };
    if (!childrenOf.get(n.parent)?.push(child)) childrenOf.set(n.parent, [child]);
  }
  for (const c of childrenOf.values()) c.sort((a, b) => a.position - b.position);

  /** Where each page a link can lead to has its anchors: by `anchorKey`, the heading's id, or "" for the page's top. Read once, and only where a link asks. */
  const places = new Map<string, Map<string, string>>();
  const placesOf = (id: string): Map<string, string> => {
    let found = places.get(id);
    if (!found) {
      found = new Map();
      const page = byId.get(id);
      if (page) {
        // By the text its headings will have, for which no link needs to lead anywhere.
        const ids = headingIds(page.node.title, page.doc, namesFor(page, null));
        for (const [key, at] of page.doc.anchors) found.set(key, at < 0 ? "" : (ids[at] ?? ""));
        headingsOf(page.doc.blocks).forEach((h, i) => {
          const key = anchorKey(h.runs.map((r) => ("text" in r ? r.text : "")).join(""));
          if (key && !found!.has(key)) found!.set(key, ids[i] ?? "");
        });
      } else
        for (const h of headingsIn(known.confluence.get(id)!.text())) {
          const key = anchorKey(h.text);
          if (key && !found.has(key)) found.set(key, h.id);
        }
      places.set(id, found);
    }
    return found;
  };
  /** The place an anchor is at on a page: "" for its top, null for one that isn't there. */
  const placeOn = (id: string, title: string, anchor: string): string | null => {
    if (!anchor) return "";
    const key = anchorKey(anchor);
    // An older address has the page's title before the heading's: `#PageTitle-Heading`.
    const named = anchorKey(title);
    const at = placesOf(id);
    return at.get(key) ?? (key.startsWith(named) ? at.get(key.slice(named.length)) : undefined) ?? null;
  };

  const proved = (id: string | undefined) => id !== undefined && (space.open.has(id) || byId.has(id));
  const nodeAt = (id: string) => space.later.get(id) ?? nodes.get(id) ?? space.beside.get(id);

  /** What's found as a page is written: nothing, for one that's only read for its headings. */
  interface Report {
    attachments: ConfluencePage["attachments"];
    names: Map<SpaceFile, string>;
    /** Links that still go to Confluence. */
    kept: Set<string>;
    left: Map<string, string>;
  }
  function namesFor(page: OpenPage, report: Report | null): Names {
    const path = paths.get(page.node.id)!;
    const leave = (link: string, why: string) => void (report && !report.left.has(link) && report.left.set(link, why));
    const toConfluence = (url: string, title?: string) => {
      report?.kept.add(url);
      return { to: url, ...(title ? { title } : {}) };
    };
    const attach = (r: Extract<Ref, { file: string }>): string | null => {
      const owner = ownerOf(r, page, byId, find);
      const file = owner?.files.get(nfc(r.file));
      if (!owner) leave(r.file, "it's a file of a page this import doesn't bring in");
      else if (!file) leave(r.file, "the page has no such file in Confluence");
      if (!file?.taken || "refused" in file.taken) return null;
      if (!report) return file.title;
      const { type, read } = file.taken;
      let name = report.names.get(file);
      if (!name) {
        name = attachmentName(file.title, type, new Set(report.names.values()));
        report.names.set(file, name);
        report.attachments.push({ path: posix.join(assetsDir(path), name), read });
      }
      return relativeTo(path, posix.join(assetsDir(path), name));
    };
    /** Whether a file's name isn't for everyone to read, as far as is known: it's in no list of this page's files, or of another's that came in. */
    const hidden = (r: Extract<Ref, { file: string }>) => !ownerOf(r, page, byId, find)?.files.has(nfc(r.file));
    /** A link to what has a Confluence id: here, in the repo, or still in Confluence, by its number. */
    const toPage = (id: string, anchor: string | undefined): ReturnType<Names["link"]> => {
      const there = known.confluence.get(id);
      const here = paths.get(id) ?? there?.path;
      if (!here) return toConfluence(numbered(space, nodeAt(id), id), proved(id) ? nodeAt(id)!.title : SOME_PAGE);
      // No title: fewer people can read that page than this one.
      const named = byId.get(id)?.node.title || there?.title;
      const title = named || REPO_PAGE;
      if (!linkable(here)) {
        const to = numbered(space, nodeAt(id), id);
        leave(to, `${here} has a \`#\` or \`?\` in its name, which no link can hold: rename it, then link it`);
        return toConfluence(to, title);
      }
      const at = anchor && report && named ? placeOn(id, title, anchor) : "";
      if (at === null) leave(`${here}#${anchor}`, "the page has no such place, so the link goes to its top");
      if (anchor && !named) leave(`${here}#${anchor}`, "fewer people can read that page, so none of its headings is named: the link goes to its top");
      return { to: `${relativeTo(path, here)}${at ? `#${encodeURIComponent(at)}` : ""}`, title };
    };
    /** Every link goes through here. A title it gives is one that's proved open, or what stands for one. */
    const link = (r: Ref): ReturnType<Names["link"]> => {
      if ("anchor" in r && !("page" in r)) {
        const at = report ? placeOn(page.node.id, page.node.title, r.anchor) : "";
        if (at === null) leave(`#${r.anchor}`, "the page has no such place: its text stays");
        return at ? { to: `#${encodeURIComponent(at)}` } : { note: "" };
      }
      if ("issue" in r) return { to: `${new URL(space.web).origin}/browse/${r.issue}` };
      if ("space" in r && !("blog" in r)) return SPACE_KEY.test(r.space) ? toConfluence(`${space.web}/spaces/${encodeURIComponent(r.space)}`) : { note: "", title: SOME_ADDRESS };
      const file = fileNamed(r, space);
      if (file) {
        const to = attach(file);
        const title = hidden(file) ? SOME_FILE : file.file;
        return to ? { to, title } : { note: "file not imported", title };
      }
      // A card for something it doesn't say: that an open page has its title is all that's known.
      const same = "card" in r ? targetsOf(r, space, find)[0] : undefined;
      if (same && proved(same)) return { note: "", title: nodeAt(same)!.title };
      if ("page" in r || "card" in r || "blog" in r) {
        const id = "page" in r ? find(r.page) : "blog" in r ? targetsOf(r, space, find)[0] : undefined;
        if (id) return toPage(id, "page" in r ? r.anchor : undefined);
        leave(nameOf(r) || "a link", "nothing of that name that's open to everyone was found: where it had no other words, its text is `a page in Confluence`");
        return { note: "", title: SOME_PAGE };
      }
      const written = (r as Extract<Ref, { url: string }>).url; // a file is one of those above
      const url = absolute(written, space.web);
      if (!url) {
        leave(written, "it isn't an address a page can link: its text stays");
        return { note: "", ...(ofSite(written, space) ? { title: SOME_ADDRESS } : {}) };
      }
      const at = addressed(written, space);
      const id = at && find(at.page);
      // One of something else of another space keeps its kind.
      if (id && (nodeAt(id) || known.confluence.has(id) || !/\/(?:folder|whiteboard|database|embed)\/\d/.test(url.pathname))) return toPage(id, at.anchor);
      // One that isn't the site's is its author's, as it's written.
      if (!ofSite(written, space)) return { to: /^[a-z][a-z0-9+.-]*:/i.test(written) ? written : url.href };
      const again = rebuilt(url, space);
      if (again) return toConfluence(again, SOME_ADDRESS);
      leave(written, "it's an address of Confluence's that import can't read, which could name a page that isn't open: its text stays");
      return { note: "", title: SOME_ADDRESS };
    };
    return {
      link,
      image: (r) => {
        const file = fileNamed(r, space);
        const to = file && attach(file);
        if (to) return { to };
        if (file && hidden(file)) return { to: null, instead: "image not imported" };
        const url = "url" in r ? absolute(r.url, space.web) : null;
        if (!url || !/^https?:$/.test(url.protocol)) return { to: null };
        return ofSite(url.href, space) || addressed(url.href, space) ? { to: null, instead: "image not imported" } : { to: url.href };
      },
      user: (id) => space.users.get(id) ?? "someone",
      children: () => (childrenOf.get(page.node.id) ?? []).map((c) => ({ title: c.title, to: relativeTo(path, c.path) })),
    };
  }
  const shown = new Set<SpaceFile>(); // the files that are beside a page now
  const done: OpenPage[] = [];
  for (const page of coming) {
    const { node } = page;
    const path = paths.get(node.id)!;
    const report: Report = { attachments: [], names: new Map(), kept: new Set(), left: new Map() };
    let body = "";
    let same = true;
    try {
      ({ body, same } = writePage(node.title, page.doc, namesFor(page, report)));
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      unfit.set(node.id, "its text is more than import can write");
      continue;
    }
    if (Buffer.byteLength(body) > MAX_PAGE_BYTES) unfit.set(node.id, `over ${MAX_PAGE_BYTES / 1024 / 1024} MiB as Markdown`);
    if (!same) out.differs.push(path);
    if (report.kept.size) out.confluenceLinks.push({ path, urls: [...report.kept] });
    for (const [link, why] of report.left) out.linksLeft.push({ path, link, why });
    out.pages.push({ path, id: idOf.get(node.id)!, title: node.title, confluenceId: node.id, labels: page.labels, body, from: node.trail.join("/"), attachments: report.attachments });
    for (const f of report.names.keys()) shown.add(f);
    done.push(page);
  }
  for (const { node, files } of done)
    for (const f of files.values()) {
      if (shown.has(f)) continue;
      out.left.push({ from: `${node.trail.join("/")}: ${f.title}`, reason: f.taken && "refused" in f.taken ? f.taken.refused : "no page that came in shows or links it" });
    }

  const macros = new Map<string, { name: string; pages: number; how: string }>();
  for (const p of coming)
    for (const [name, how] of p.doc.macros) {
      const key = `${name}\0${how}`;
      macros.set(key, { name, how: HOW[how], pages: (macros.get(key)?.pages ?? 0) + 1 });
    }
  out.macros = [...macros.values()].sort((a, b) => b.pages - a.pages || (a.name < b.name ? -1 : 1));
  const by = <K extends string>(k: K) => (a: Record<K, string>, b: Record<K, string>) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0);
  out.left.sort(by("from"));
  out.skipped.sort(by("path"));
  return out;
}

/** Directories in each other under the pages' own. What's deeper goes in the last, since a path has a limit. */
const MAX_DIRS = 12;

/** Gives each page its path: its parents as directories, whether or not they came in. */
function place(coming: readonly OpenPage[], space: Space, base: string, known: KnownPages): { paths: Map<string, string>; idOf: Map<string, string> } {
  const name = namer(known);
  const paths = new Map<string, string>();
  const idOf = new Map<string, string>();
  const dirs = new Map<string, string>();
  const top = base.split("/").length;
  const unnamed = (n: TreeNode) => `${n.type === "page" ? "page" : n.type}-${n.id}`;
  /** The directory of what's in `n`, whose own parents have theirs. */
  const dirIn = (n: TreeNode | undefined): string => {
    if (!n) return base;
    let dir = dirs.get(n.id);
    if (dir === undefined) {
      const page = paths.get(n.id) ?? known.confluence.get(n.id)?.path;
      if (page) dir = page.replace(/\.md$/, "");
      else if (space.under && !space.under(n.trail)) dir = base; // what's around a section picked isn't
      else dir = `${dirIn(n.parent ? space.nodes.get(n.parent) : undefined)}/${stemFor(n.title, unnamed(n))}`;
      if (dir.split("/").length > top + MAX_DIRS) dir = posix.dirname(dir);
      dirs.set(n.id, dir);
    }
    return dir;
  };
  // The outermost first, so a page's directory is known before what's in it is placed.
  const order = [...coming].sort((a, b) => a.node.trail.length - b.node.trail.length || a.node.position - b.node.position || (BigInt(a.node.id) < BigInt(b.node.id) ? -1 : 1));
  for (const { node } of order) {
    const at = name(dirIn(node.parent ? space.nodes.get(node.parent) : undefined), stemFor(node.title, unnamed(node)));
    paths.set(node.id, at.path);
    idOf.set(node.id, at.id);
  }
  return { paths, idOf };
}

/** An address as a link or an image can have it, from one written on a page of the site; null for any other. One from before the site had `/wiki` in its addresses is read as if it did. */
function absolute(written: string, web: string): URL | null {
  const address = /^\/(?:display|pages|spaces|download|x)\//.test(written) ? `/wiki${written}` : written;
  if (!URL.canParse(address, `${web}/`)) return null;
  const u = new URL(address, `${web}/`);
  return /^(?:https?|mailto|tel|ftp):$/.test(u.protocol) ? u : null;
}

const onSite = (url: URL, space: Space) => space.hosts.has(url.host) && /^\/wiki(?:\/|$)/.test(url.pathname);

/** Where Atlassian's Cloud sites are, and where older ones were. */
const CLOUD = [".atlassian.net", ".jira.com"];

/** Jira's own addresses, on the same host: nothing of Confluence's is in one. */
const JIRA = /^\/(?:browse|jira|issues|projects|secure|servicedesk)(?:\/|$)/;

/**
 * Whether an address is of this site or another Atlassian Cloud one, or has such a site's name anywhere in
 * it, as a sign-in's or a mail filter's has. One encoded more often than it's read is taken to.
 */
function ofSite(written: string, space: Space): boolean {
  const url = absolute(written, space.web);
  const as = [plainly(written), plainly(url?.href ?? "")].join(" ").toLowerCase();
  if (/%[0-9a-f]{2}/.test(as)) return true;
  const hosts = [...space.hosts, ...CLOUD];
  if (url && JIRA.test(url.pathname) && hosts.some((h) => url.host.endsWith(h)) && !as.includes("/wiki")) return false;
  return hosts.some((h) => as.includes(h));
}

/** What page an address names, and the place on it: one of the site's, or, whatever its host, one with the number of something in this space. */
function addressed(written: string, space: Space): { page: PageName; anchor?: string } | null {
  const url = absolute(written, space.web);
  const at = url && confluencePage(url);
  if (!at || onSite(url, space)) return at;
  return "id" in at.page && [space.nodes, space.later, space.beside].some((tree) => tree.has((at.page as { id: string }).id)) ? at : null;
}

/** Where a page is by its number alone; what isn't a page, by its kind and number. */
function numbered(space: Space, node: TreeNode | undefined, id: string): string {
  return node && node.type !== "page" && node.type !== "blogpost" ? `${space.web}/spaces/${encodeURIComponent(space.key)}/${node.type}/${id}` : `${space.web}/pages/viewpage.action?pageId=${id}`;
}

/** An address of Confluence's that has only keys and numbers in it, written again from those; null for any other. */
function rebuilt(url: URL, space: Space): string | null {
  const web = onSite(url, space) ? space.web : url.protocol === "https:" && CLOUD.some((h) => url.host.endsWith(h)) ? `${url.origin}/wiki` : null;
  if (!web) return null;
  // A space's address as it was: `display/ENG`, or `spaces/viewspace.action?key=ENG`.
  const older = /^\/wiki\/display\/([^/]+)\/?$/.exec(url.pathname)?.[1] ?? (url.pathname === "/wiki/spaces/viewspace.action" ? url.searchParams.get("key") : null);
  if (older) return SPACE_KEY.test(older) ? `${web}/spaces/${older}` : null;
  const [, key, kind, number] = /^\/wiki\/spaces\/(?![^/]*\.action$)(~?[A-Za-z0-9._-]{1,255})(?:\/(?:(?:overview|pages|blog)|(folder|whiteboard|database|embed)\/(\d{1,20})(?:\/.*)?)?)?$/.exec(url.pathname) ?? [];
  if (key) return `${web}/spaces/${key}${kind ? `/${kind}/${number}` : ""}`;
  const at = confluencePage(url)?.page;
  return at && "id" in at ? `${web}/pages/viewpage.action?pageId=${at.id}` : null;
}

/** The file a link or an image names: an attachment, or one by its address on the site. */
function fileNamed(r: Ref, space: Space): Extract<Ref, { file: string }> | undefined {
  if ("file" in r) return r;
  const url = "url" in r ? absolute(r.url, space.web) : null;
  const at = url && onSite(url, space) ? /\/download\/(?:attachments|thumbnails)\/(\d{1,20})\/([^/]+)$/.exec(url.pathname) : null;
  return at ? { file: decoded(at[2]!.replace(/\+/g, " ")), on: { id: at[1]! } } : undefined;
}

/** The page an address of Confluence's form names, by its id, its short form or its title, and the place on it. */
function confluencePage(url: URL): { page: PageName; anchor?: string } | null {
  const hash = fragment(url.hash);
  const anchor = hash ? { anchor: hash } : {};
  const id = /\/(?:pages(?:\/edit(?:-v\d+)?)?|folder|whiteboard|database|embed|blog\/\d{4}\/\d\d?\/\d\d?)\/(\d{1,20})(?:\/|$)/.exec(url.pathname)?.[1] ?? (/^\d{1,20}$/.test(url.searchParams.get("pageId") ?? "") ? url.searchParams.get("pageId")! : undefined);
  if (id) return { page: { id }, ...anchor };
  const tiny = /\/x\/([A-Za-z0-9_-]{1,20})\/?$/.exec(url.pathname);
  const short = tiny && tinyPage(tiny[1]!);
  if (short) return { page: { id: short }, ...anchor };
  // An older form yet: `viewpage.action?spaceKey=ENG&title=Deploy+guide`.
  const [inSpace, title] = [url.searchParams.get("spaceKey"), url.searchParams.get("title")];
  if (inSpace && title && /\/pages\/viewpage\.action$/.test(url.pathname)) return { page: { space: inSpace, title }, ...anchor };
  const display = /\/display\/([^/]+)\/([^/]+)\/?$/.exec(url.pathname);
  return display ? { page: { space: decoded(display[1]!), title: decoded(display[2]!.replace(/\+/g, " ")) }, ...anchor } : null;
}
