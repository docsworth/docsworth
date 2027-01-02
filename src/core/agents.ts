// Whether an agent wrote a change: how Docsworth says so in a commit, and how a page's history tells.
// Told, never judged: a yes only where something says it, and silence is never a no.

/** Ends the message of a commit of a page an agent wrote through Docsworth. */
export const AGENT_TRAILER = "Docsworth-Agent: yes";

/**
 * The addresses agents give their commits, as author or co-author: each seen in public commits on 2026-12-30, and
 * Codex's in its vendor's docs too. Not `copilot@github.com`: VS Code wrote it under commits Copilot had no part in.
 */
const ADDRESSES = [
  "noreply@anthropic.com", // Claude Code
  "noreply@openai.com", // Codex
  "cursoragent@cursor.com", // Cursor
  "223556219+Copilot@users.noreply.github.com", // Copilot, as a co-author
  "198982749+Copilot@users.noreply.github.com", // Copilot's coding agent, as the author
];

/** Whether a commit's author is an agent, by the address. */
export const isAgentAddress = (email: string) => ADDRESSES.some((a) => a.toLowerCase() === email.toLowerCase());

/**
 * The lines of a commit's message that say an agent had a hand in it, as `git --grep` takes them (extended, any case).
 * On any line, not in the last block alone as trailers are read: a squash on GitHub puts the messages of several commits
 * one after the other, and gathers only the co-authors at the end.
 */
export const AGENT_LINES = [AGENT_TRAILER, `Co-authored-by: .*<(${ADDRESSES.map((a) => a.replace(/[.+]/g, "\\$&")).join("|")})>`].map((line) => `^${line}[[:space:]]*$`);

/** What a write came from, where that's known. */
export type WrittenFrom = "agent" | "the web app" | "the browser extension";

/** The names agents give themselves to an MCP server (`clientInfo`): Codex's from its source, the others from a public list of them. */
const AGENT_CLIENTS = new Set(["claude-code", "codex-mcp-client", "cursor-vscode"]);
/** What Docsworth's own clients call themselves (packages/ui/src/client.ts), each with a person at it. */
const OUR_CLIENTS = new Map<string | undefined, WrittenFrom>([
  ["docsworth-web", "the web app"],
  ["docsworth-extension", "the browser extension"],
]);

/**
 * What a session's writes come from. `docsworth mcp` (stdio) is started by an agent's host alone. Over HTTP, a client is
 * what it calls itself, and one with a name we don't know (a script's, say) is null. Its own word, so nothing is decided by it.
 */
export const writtenFrom = (surface: "stdio" | "http", client: string | undefined): WrittenFrom | null =>
  surface === "stdio" || AGENT_CLIENTS.has(client ?? "") ? "agent" : (OUR_CLIENTS.get(client) ?? null);
