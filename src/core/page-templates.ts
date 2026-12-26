import { lstatSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { type Identity, redactLinks } from "./acl.js";
import { splitFrontmatter } from "./frontmatter.js";
import { newPagePath, type NewPageType } from "./new-page.js";
import { readRegular } from "./regular-file.js";
import type { Repo } from "./repo.js";
import { ACL_INTERNAL, ID_RE } from "./schema.js";
import { NEW_PAGE_DIR } from "./templates.js";
import { isOneLine } from "./writes.js";

// A team's own page templates: `.knowledge/templates/<name>.md`, which Capture offers beside
// Docsworth's (templates.ts). They aren't pages: no agent is given one, and none has an owner, a
// review date or an audience. So everyone the server answers is offered the same ones, and a
// template that names what not everyone can see isn't offered at all.

export const TEMPLATES_DIR = ".knowledge/templates";
export const MAX_TEMPLATES = 50;
export const TEMPLATE_MAX_BYTES = 16 * 1024;
const FIELDS = new Set(["title", "type", "dir"]);

export interface PageTemplate {
  /** Its file's name. One named as a type is what a new page of that type starts from. */
  name: string;
  title: string;
  type: NewPageType;
  /** Where its page starts, under the knowledge root; without it, where the type goes. */
  dir?: string;
  /** Where its links are written from: a page in that directory. */
  path: string;
  body: string;
}

/** What lint says of a file in the directory: why it isn't offered, or, `offered`, what of it isn't read. */
export interface TemplateProblem {
  path: string;
  problem: string;
  offered: boolean;
}

/** A reader who sees only what every reader does. */
export const ANYONE: Identity = { mode: "github", login: null, teams: new Set(), repoAccess: true, canWrite: false };

/**
 * The repository's templates, by name, and what's wrong with the rest. Read from the disk as it is
 * now, through no link. `open`: does `text`, written at `path`, read the same to everyone? The
 * server's also knows the mirrored pages it serves, and remembers its answers.
 */
export function pageTemplates(
  repo: Repo,
  open: (text: string, path: string) => boolean = (text, path) => redactLinks(text, path, repo, ANYONE) === text,
): { templates: PageTemplate[]; problems: TemplateProblem[] } {
  const templates: PageTemplate[] = [];
  const problems: TemplateProblem[] = [];
  const refuse = (path: string, problem: string) => void problems.push({ path, problem, offered: false });
  const at = lstatSync(join(repo.root, TEMPLATES_DIR), { throwIfNoEntry: false });
  if (!at) return { templates, problems };
  let names: string[];
  try {
    if (!at.isDirectory() || !lstatSync(join(repo.root, ".knowledge")).isDirectory()) throw new Error("a link, or a file");
    // Anything else (an editor's swap file, a `.DS_Store`) isn't meant as one.
    names = readdirSync(join(repo.root, TEMPLATES_DIR)).filter((n) => n.endsWith(".md") && !n.startsWith(".")).sort();
  } catch {
    refuse(TEMPLATES_DIR, "isn't a directory of the repository's own that can be read, so no template in it is");
    return { templates, problems };
  }
  for (const [i, file] of names.entries()) {
    const path = `${TEMPLATES_DIR}/${file}`;
    if (i >= MAX_TEMPLATES) {
      refuse(path, `is past the first ${MAX_TEMPLATES} templates, by name`);
      continue;
    }
    const read = templateAt(repo, path, file.slice(0, -3), open);
    if ("problem" in read) refuse(path, read.problem);
    else {
      templates.push(read.template);
      if (read.unread.length) problems.push({ path, problem: `a template has only \`title\`, \`type\` and \`dir\`: ${read.unread.map((k) => `\`${k.slice(0, 100)}\``).join(", ")} does nothing here`, offered: true });
    }
  }
  return { templates, problems };
}

function templateAt(repo: Repo, file: string, name: string, open: (text: string, path: string) => boolean): { template: PageTemplate; unread: string[] } | { problem: string } {
  if (!ID_RE.test(name)) return { problem: "isn't named in lowercase letters, digits and dashes" };
  let text: string;
  try {
    const f = readRegular(join(repo.root, file), { cap: TEMPLATE_MAX_BYTES });
    if (!f) return { problem: "isn't a regular file" };
    if (!f.bytes) return { problem: `is over ${TEMPLATE_MAX_BYTES / 1024} KB` };
    text = new TextDecoder("utf-8", { fatal: true }).decode(f.bytes);
  } catch {
    return { problem: "can't be read as UTF-8 text" };
  }
  const doc = splitFrontmatter(text);
  if (!doc.data) return { problem: doc.error ?? "has no frontmatter" };
  const { title, type, dir: given } = doc.data;
  if (!isOneLine(title, 200)) return { problem: "`title` must be one line of 1 to 200 characters" };
  if (typeof type !== "string" || !Object.hasOwn(NEW_PAGE_DIR, type)) return { problem: "`type` must be runbook, service, guide or policy; ADRs are written by hand" };
  if (Object.hasOwn(NEW_PAGE_DIR, name) && name !== type) return { problem: `is named for the type \`${name}\`, which it replaces the template of, but its \`type\` is \`${type}\`` };
  const root = repo.config.knowledge_root;
  if (given !== undefined && !isOneLine(given, 200)) return { problem: `\`dir\` must be a relative path under ${root}/ without . or .. segments` };
  const dir = given?.replace(/\/+$/, "");
  const path = newPagePath(root, type as NewPageType, dir, name);
  if (path === null) return { problem: `\`dir\` must be a relative path under ${root}/ without . or .. segments` };
  const body = doc.body.replace(/\r\n?/g, "\n").replace(/^\n+/, "");
  if (!body.trim()) return { problem: "has no text" };
  // Everyone is offered it, so it may name only what everyone sees: in its text, its title, and its
  // directory, which says there is one where all that's in it is hidden.
  if (![title, body].every((t) => open(t, path))) return { problem: "links or names a page that not everyone can see, or that isn't there" };
  const inside = `${posix.join(root, dir ?? NEW_PAGE_DIR[type as NewPageType])}/`;
  const there = [...repo.pages, ...repo.invalid].filter((p) => p.path.startsWith(inside));
  if (dir !== undefined && there.length && !there.some((p) => "acl" in p && p.acl === ACL_INTERNAL)) return { problem: "`dir` names a directory whose pages not everyone can see" };
  return { template: { name, title, type: type as NewPageType, ...(dir !== undefined ? { dir } : {}), path, body }, unread: Object.keys(doc.data).filter((k) => !FIELDS.has(k)) };
}
