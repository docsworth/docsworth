import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { canSee, visiblePages } from "./acl.js";
import { channelViews } from "./channel-view.js";
import { type Config, CONFIG_PATH, loadConfig } from "./config.js";
import { UserError } from "./errors.js";
import { asText, indexTree, latin1, PAGE } from "./freshness.js";
import { frontmatterSpan } from "./frontmatter.js";
import { pageStatus } from "./gate.js";
import { GIT } from "./git.js";
import { type Checkout, gitTop, inspectKept, knowledgePrefix } from "./history.js";
import { originOf } from "./link-reader.js";
import { busyFiles, filesNamed, type Hit, isPlainPath, type Look, mayName, named, namedInFull, treeAt, writes } from "./naming.js";
import { ANYONE } from "./page-templates.js";
import { printable } from "./printable.js";
import { isPage, loadRepo, type Page, parsePage, served, walkMarkdown } from "./repo.js";
import { isAt } from "./schema.js";
import { serverProblem } from "./session-context.js";
import { COPIES_DIR } from "./verified-copies.js";

// `docsworth describes <file>`: the pages that describe one file, by `affected`'s rule (naming.ts), for whoever is about to change
// it, and the sentence that tells an agent there are some (the plugin's hook on its edits). Offline: the clone's files and git,
// nothing fetched and nothing written. Nobody's identity is checked, so only pages everyone can see are named or counted, and no
// more is said: that a file is described by a page someone can't see is for that page's readers.

export interface DescribingPage {
  id: string;
  title: string;
  /** From the knowledge repository's top. */
  path: string;
  owner_team: string;
  status: Page["status"];
  last_verified: string;
  /** Agents may cite it now. */
  citable: boolean;
  /** Where it names the file: in its `sources`, or only in its text. */
  named_in: Hit["named_in"];
  /** What its `sources` name is this folder, from the top, which the file is in. */
  folder?: string;
  /** An agent that changes the file is told of it (`agentSentence`). By a folder, once a session for all its files. */
  agents_told: boolean;
}

export interface Describes {
  /** From the top of its repository. */
  file: string;
  /** Those that name it in `sources` first, then those that name its folder there, then by path. */
  pages: DescribingPage[];
}

/** A file in a checkout: its path from the top, whether it's there yet or not. `own`: the pages are in that repository too, here or in another worktree of it. */
interface Place {
  top: string;
  path: string;
  own: boolean;
}

export async function describes(dir: string, file: string, now: Date): Promise<Describes> {
  const config = loadConfig(dir);
  const place = placeOf(dir, file);
  if (!place) throw new UserError(`${file} isn't in a git checkout, so there's no telling which file of a repository it is`);
  const { top, path, own } = place;
  const repo = loadRepo(dir, config, { now, quiet: true });
  const inSources = (p: Page) => p.sources?.some((s) => isAt(s.path, path)) ?? false;
  const inText = (p: Page) => own && writes(p.body, basename(path));
  // As agents are answered. git is asked only what these pages need of it.
  const likely = visiblePages(repo, ANYONE).map((p) => served(repo, p)).filter((p) => p.status !== "deprecated" && (inSources(p) || inText(p)));
  const slug = likely.some(inSources) ? slugOf(config, place) : undefined;
  const look: Look = { diff: new Map([[latin1(path), { change: "changed" }]]), slug, ...(likely.some(inText) ? await filesAt(top, path) : { trees: null, busy: new Set() }) };
  // Not by how a path ends (`ops/restart.sh`): enough for a report, not to stop an agent for.
  const whole = look.trees && { ...look, trees: { now: { ...look.trees.now, byBase: new Map() }, then: { ...look.trees.then, byBase: new Map() } } };

  const view = channelViews(repo)();
  const prefix = knowledgePrefix(dir);
  const pages = likely.flatMap((page): DescribingPage[] => {
    const from = prefix + page.path;
    // Not by a source that's hidden: its path can be a page's.
    const isShown = ({ named_in, path: at }: Hit) => named_in === "text" || view.text(page, asText(at)) === asText(at);
    // One way is said: the file itself, else the nearest folder it's in.
    const hit = (text: string, by = look) => filesNamed(named(page), text, latin1(from), by).filter(isShown).sort((a, b) => b.path.length - a.path.length)[0];
    // Read from the text as everyone is shown it, never from what's hidden of it.
    if (!hit(page.body)) return [];
    const shown = view.text(page, page.body);
    // What agents are told by, where there is one, is what's said: told by its folder, a page can't be counted as naming the file.
    const forAgents = hit(shown, whole ?? look);
    const found = forAgents ?? hit(shown);
    if (!found) return [];
    const { citable } = pageStatus(page, repo, now);
    return [
      {
        id: view.text(page, page.id),
        title: view.text(page, page.title),
        path: view.text(page, page.path),
        owner_team: view.text(page, page.owner_team),
        status: page.status,
        last_verified: page.last_verified,
        citable,
        named_in: found.named_in,
        ...(found.files && { folder: asText(found.path) }),
        agents_told: citable && !PAGE.test(path) && forAgents !== undefined,
      },
    ];
  });
  const rank = (p: DescribingPage) => (p.named_in === "text" ? 2 : p.folder === undefined ? 0 : 1);
  return { file: path, pages: pages.sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : 1)) };
}

/** What `sources` call the repository a file is in, in lower case. */
const slugOf = (config: Config, { top, own }: Place): string | undefined => ((own && config.github.repo) || originOf(top)()?.repo)?.toLowerCase();

/** What a path in a page's text is looked up in: the repository's files, and which of them are always changing. */
async function filesAt(top: string, path: string): Promise<Pick<Look, "trees" | "busy">> {
  const at = await inspectKept(GIT, top, { shallowToo: true });
  // Where git can't say (no commit yet), this file is the one that's known.
  const [tree, busy] = "why" in at ? [indexTree([]), new Set<string>()] : await Promise.all([treeAt(at, at.head), busyFiles(at, at.head)]);
  // One that git doesn't have yet is there all the same, for a page that names it whole.
  tree.files.add(latin1(path));
  return { trees: { now: tree, then: tree }, busy };
}

function placeOf(dir: string, file: string): Place | null {
  const abs = resolve(file);
  let folder = dirname(abs);
  while (!existsSync(folder)) folder = dirname(folder); // a new file can be in a new folder
  const real = realpathSync(folder);
  const top = gitTop(real);
  if (top === null) return null;
  const pagesTop = gitTop(dir);
  const own = pagesTop !== null && (pagesTop === top || gitDirOf(pagesTop) === gitDirOf(top));
  return { top, path: relative(top, join(real, relative(folder, abs))).split(sep).join("/"), own };
}

/** The git directory of the checkout at `top`, which its repository's worktrees share. */
function gitDirOf(top: string): string {
  const dot = join(top, ".git");
  if (statSync(dot).isDirectory()) return realpathSync(dot);
  const read = (path: string) => readFileSync(path, "utf8").replace(/^gitdir: /, "").trim();
  const own = resolve(top, read(dot));
  const shared = join(own, "commondir");
  return realpathSync(existsSync(shared) ? resolve(own, read(shared)) : own);
}

/** Past this many markdown files, an agent's edits aren't looked up: reading them takes about a second. */
export const MAX_READ = 5000;

/**
 * What an agent that changes `file` is told, once: that pages describe it, how many, and how to find them. Null where there's nothing to
 * say. Only pages worth stopping for count: citable now, and naming the file, or its folder, in `sources`, or the file by its whole path. None does for a document:
 * a page whose source is a README was copied from it, and says what the agent is reading already.
 *
 * It names no page. An id, a title or a path is its author's words, and this stands where instructions do (session-context.ts). The
 * count is ours, and the path is the agent's own: one that could hold a sentence isn't repeated.
 *
 * `once`: whether the session hears of a folder, given by its whole path, for the first time. A page that names a file's folder is told of
 * once for all its files: at each, an agent at work in one service would read the same line at every edit. Not given, none is told of by a folder.
 * It's asked last, once the rest is known: the plugin's hook marks the file as answered there, and one cut off after that is never told of.
 */
export async function agentSentence(dir: string, file: string, now: Date, env: NodeJS.ProcessEnv = process.env, most = MAX_READ, once: (folder: string) => boolean = () => false): Promise<string | null> {
  if (env.DOCSWORTH_SESSION_CONTEXT === "off" || !existsSync(join(dir, CONFIG_PATH))) return null;
  const config = loadConfig(dir);
  const place = placeOf(dir, file);
  if (!place || PAGE.test(place.path) || !mayDescribe(dir, config, place, most)) return null;
  // `search` is the server's: where it couldn't start, an agent would be sent to a tool that isn't there.
  if (serverProblem(dir, config, env)) return null;
  const pages = (await describes(dir, file, now)).pages.filter((p) => p.agents_told);
  const fresh = new Set([...new Set(pages.flatMap((p) => p.folder ?? []))].filter((folder) => once(join(place.top, folder))));
  const told = pages.filter((p) => p.folder === undefined || fresh.has(p.folder));
  const n = told.length;
  if (!n) return null;
  // Of its folder alone, a page says less.
  const what = told.some((p) => p.folder === undefined) ? "" : "the folder of ";
  const which = /^[\p{L}\p{N}_.@+/-]{1,200}$/u.test(place.path) ? `\`${place.path}\`` : "this file";
  return (
    `${n === 1 ? "1 page in your team's knowledge base describes" : `${n} pages in your team's knowledge base describe`} ${what}${which}. ` +
    `${n === 1 ? "It" : "They"} may say why the file is as it is, so check a change to it against ${n === 1 ? "that page" : "them"}: ` +
    `Docsworth's \`search\` with ${which === "this file" ? "its" : "that"} path gives ${n === 1 ? "it" : "them"} first.`
  );
}

/** Whether a page could describe the file, by the pages' files as they are, before the repository is loaded: for nearly every file an agent changes, none does. */
function mayDescribe(dir: string, config: Config, place: Place, most: number): boolean {
  const { path: file, own } = place;
  const pages = walkMarkdown(join(dir, config.knowledge_root));
  if (pages.length > most) return false;
  const prefix = knowledgePrefix(dir);
  const folders = file.split("/").slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join("/"));
  // Asked of git, and once: many repositories have a folder of the same name, such as `src`.
  let slug: string | undefined | null = null;
  const isHere = (repo: string) => repo.toLowerCase() === (slug === null ? (slug = slugOf(config, place)) : slug);
  // Local mode: a draft's verified copy, which agents are answered from, isn't where its page is.
  return [...pages, ...walkMarkdown(join(dir, COPIES_DIR))].some((abs) => {
    const text = readFileSync(abs, "utf8");
    const path = relative(dir, abs).split(sep).join("/");
    const from = prefix + path;
    const copy = path.startsWith(COPIES_DIR);
    const head = text.slice(0, frontmatterSpan(text)?.bodyStart ?? 0);
    // YAML can write a path in `sources` with escapes, and one with a space on two lines.
    const listed = head.includes(file) || head.includes("\\") || (head.includes("sources") && (!isPlainPath(file) || folders.some((f) => head.includes(f))));
    if (!listed && !(own && (copy ? writes(text, basename(file)) : mayName(text, from, file)))) return false;
    // One that not everyone can see takes no longer than one that says nothing of the file.
    const page = parsePage(path, text, { quiet: true });
    if (!isPage(page) || page.status === "deprecated" || !canSee(page, ANYONE)) return false;
    return Boolean(page.sources?.some((s) => isAt(s.path, file) && isHere(s.repo))) || (own && (copy || namedInFull(page.body, latin1(from), [latin1(file)]).size > 0));
  });
}

/** The pages for a terminal, every line escaped: names and titles come from the repository. */
export function formatDescribes({ file, pages }: Describes): string {
  if (!pages.length) return printable(`No page that everyone can see describes ${file}.`);
  const day = (p: DescribingPage) => (p.status === "draft" ? "a draft" : `verified ${p.last_verified}`);
  return [
    `${pages.length === 1 ? "1 page describes" : `${pages.length} pages describe`} ${file}:`,
    ...pages.map((p) => `  ${p.path}: ${p.title} (${p.owner_team}, ${day(p)}), which names ${p.folder === undefined ? "it" : `${p.folder}/`} in its ${p.named_in}`),
  ]
    .map(printable)
    .join("\n");
}
