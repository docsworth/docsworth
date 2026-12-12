import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { looksSecret } from "./audit-log.js";
import { splitFrontmatter } from "./frontmatter.js";
import { DRAFT_MAX_CHARS } from "./service.js";
import { isOneLine } from "./writes.js";

/**
 * Claude Code's memory notes, offered as draft pages. Agents write what they learn there, a
 * runbook in all but name more than once, and the notes stay on one machine with no owner and
 * no review. This reads them and suggests `draft_page` arguments for the ones worth a page.
 * It writes nothing: the person picks which to draft, for which team and audience, and the
 * drafts go through `draft_page` like any other (the plugin's memory-to-pages skill).
 */

/** The note types that hold knowledge about the work; `user` and `feedback` notes are about the person. */
export const OFFERED_TYPES = ["project", "reference"] as const;

export interface MemoryNote {
  /** The file name, e.g. `railway-skipped-deploy.md`. */
  file: string;
  /** Its frontmatter `name`, else the file name without `.md`. */
  name: string;
  type: string | null;
  description: string | null;
  /** `metadata.modified` (or `modified`), as written. */
  modified: string | null;
  /** The whole file, for the line screen. */
  text: string;
  body: string;
  /** Set when it opens a frontmatter block that doesn't parse. */
  unparsed?: true;
}

/** What `draft_page` is given for a note. `owner_team`, `type` and `acl` are the person's to choose. */
export interface DraftSuggestion {
  title: string;
  description?: string;
  body: string;
  reason: string;
  /** Unknown: a note doesn't say who may read what it holds. Ask; never assume `internal`. */
  acl: null;
}

export interface NotesReport {
  dir: string;
  offered: { file: string; name: string; type: string; modified: string | null; draft: DraftSuggestion }[];
  /**
   * Of an offered type, but not offered, and why. By file and reason only: a held note's name
   * or dates may be what holds it back, so nothing of its content is in the report.
   */
  held: { file: string; type: string; why: string }[];
  /** Notes of other types (a type Claude Code doesn't write is `other`), or none, and why there's none. */
  skipped: { file: string; type: string | null; why?: string }[];
}

/** The note types Claude Code writes; any other is reported as `other`, not as written. */
const KNOWN_TYPES = new Set(["user", "feedback", "project", "reference"]);
/** A date as Claude Code writes `modified`, the only form the report shows. */
const DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z?)?$/;

/**
 * Where Claude Code keeps a project's memory notes: under its config directory
 * (`CLAUDE_CONFIG_DIR`, else `~/.claude`), in `projects/<path>/memory`, where `<path>` is the
 * repository's main checkout with every character but a letter or digit written as `-`. A
 * worktree's notes are its main checkout's. Outside git, the project's own path.
 */
export function memoryDirFor(project: string, env: NodeJS.ProcessEnv = process.env): string {
  const config = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  return join(config, "projects", mainCheckout(resolve(project)).replace(/[^A-Za-z0-9]/g, "-"), "memory");
}

function mainCheckout(project: string): string {
  try {
    const common = execFileSync("git", ["-C", project, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return basename(common) === ".git" ? dirname(common) : project;
  } catch {
    return project;
  }
}

/** Every note in `dir` but the index (`MEMORY.md`), by file name. */
export function readMemoryNotes(dir: string): MemoryNote[] {
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md") && e.name !== "MEMORY.md")
    .map((e) => e.name)
    .sort();
  return files.map((file) => {
    const text = readFileSync(join(dir, file), "utf8");
    const doc = splitFrontmatter(text, { quiet: true });
    const data = doc.data ?? {};
    const meta = (typeof data.metadata === "object" && data.metadata !== null ? data.metadata : {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" ? v : v instanceof Date ? v.toISOString() : null);
    const modified = str(meta.modified) ?? str(data.modified);
    return {
      file,
      name: str(data.name) ?? file.replace(/\.md$/, ""),
      type: str(meta.type) ?? str(data.type),
      description: str(data.description),
      modified: modified !== null && DATE.test(modified) ? modified : null,
      text,
      body: doc.data ? doc.body : text,
      ...(!doc.data && /^---\r?\n/.test(text) ? { unparsed: true as const } : {}),
    };
  });
}

/** Which notes to offer, with a draft each, and which are held back and why. */
export function offerNotes(dir: string, notes: MemoryNote[]): NotesReport {
  const report: NotesReport = { dir, offered: [], held: [], skipped: [] };
  for (const note of notes) {
    // A file name is shown in every list: one that looks like a secret is withheld too.
    const file = looksSecret(note.file) ? "(a file whose name looks like a secret)" : note.file;
    if (!note.type || !(OFFERED_TYPES as readonly string[]).includes(note.type)) {
      const type = note.type === null ? null : KNOWN_TYPES.has(note.type) ? note.type : "other";
      report.skipped.push({ file, type, ...(note.unparsed ? { why: "its frontmatter doesn't parse as YAML" } : {}) });
      continue;
    }
    const r = file === note.file ? suggest(note) : { why: "its file name looks like a secret; rename the file to offer it" };
    if ("why" in r) report.held.push({ file, type: note.type, why: r.why });
    else report.offered.push({ file, name: note.name, type: note.type, modified: note.modified, draft: r });
  }
  return report;
}

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

/**
 * The draft for one note, checked as `draft_page` checks it, or why there's none. A secret is
 * looked for twice: on each line of the file as written, and in each value it would send as
 * YAML decoded it (`gh\u0070_` in a quoted name is a token once parsed). `looksSecret` is a
 * heuristic, so the skill still shows the person every draft in full before anything opens.
 */
function suggest(note: MemoryNote): DraftSuggestion | { why: string } {
  const raw = note.text.split(/\r\n?|\n/);
  const line = raw.findIndex((l) => looksSecret(l) || PRIVATE_KEY.test(l));
  if (line >= 0) return { why: `line ${line + 1} looks like a secret (a token, key or password); remove it from the note to offer it` };
  const body = note.body.trim();
  if (!body) return { why: "it has no text after its frontmatter" };
  if (body.length > DRAFT_MAX_CHARS) return { why: `it's over ${DRAFT_MAX_CHARS / 1024} KB, the most a draft takes` };

  const title = titleOf(note.name);
  if (!isOneLine(title, 200)) return { why: "its name doesn't make a title of one line of 1 to 200 characters" };
  const description = descriptionOf(note.description);
  const date = note.modified ? ` (last changed ${note.modified.slice(0, 10)})` : "";
  const reason = `Drafted from a Claude Code memory note, \`${note.file}\`${date}, so its owners can review it and it reaches more than one machine.`;
  const draft: DraftSuggestion = { title, ...(description ? { description } : {}), body, reason, acl: null };
  // What it sends, and what YAML decoded it from: a title drops a name's `_`, so `ghp_x`
  // reads as `Ghp x` once it's a title, and only the name shows the token.
  const decoded = [["name", note.name], ["description", note.description ?? ""], ["title", title], ["description", description ?? ""], ["reason", reason], ["body", body]] as const;
  const field = decoded.find(([, v]) => v.split(/\r\n?|\n/).some((l) => looksSecret(l) || PRIVATE_KEY.test(l)));
  if (field) return { why: `its ${field[0]}, as YAML reads it, looks like a secret; remove it from the note to offer it` };
  return draft;
}

/** `railway-skipped-deploy` → `Railway skipped deploy`; a name with spaces is kept as written. */
function titleOf(name: string): string {
  const words = /\s/.test(name.trim()) ? name.trim() : name.trim().replace(/[-_]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** One line of at most 280 characters, cut at a word, or nothing when that can't be made. */
function descriptionOf(text: string | null): string | undefined {
  if (text === null) return undefined;
  let one = text.replace(/[\s\u0085\u2028\u2029]+/g, " ").trim();
  if (one.length > 280) {
    // The last space in the first 280 characters ends the last whole word: with the ellipsis, 280 at most.
    const cut = one.slice(0, 280);
    const at = cut.lastIndexOf(" ");
    // With no space to cut at, 279 units, not half of a character written as two.
    const units = one.slice(0, 279).replace(/[\uD800-\uDBFF]$/, "");
    one = `${at > 0 ? cut.slice(0, at) : units}…`;
  }
  return isOneLine(one, 280) ? one : undefined;
}
