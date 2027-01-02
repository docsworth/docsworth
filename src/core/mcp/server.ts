import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type CallToolResult, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { GitHubError } from "../github.js";
import { NoAccess } from "../errors.js";
import { IdentityError } from "../identity.js";
import type { Identity } from "../acl.js";
import { takeCall } from "../call-identity.js";
import { COMMENT_ACTIONS, REPORT_MAX } from "../comments.js";
import { toolRefusal } from "../policy.js";
import { MAX_SOURCES, MAX_SUPERSEDES, PAGE_TYPES, STATUSES } from "../schema.js";
import { CHANGED_WITHIN, type ChangedWithin, MAX_LINK_PATHS, MAX_TITLE_IDS, WRITE_TOOLS } from "../tool-registry.js";
import { type KnowledgeService, ToolError } from "../service.js";
import { PACKAGE_VERSION } from "../version.js";
import { INSTRUCTIONS, LOCAL_INSTRUCTIONS, LOCAL_WRITE_TOOLS, marked, polishPrompt, readDescription, searchDescription } from "./text.js";

const idArg = z.string().min(1).describe("Stable page id, e.g. `rb-deploy-prod`");
// Loose: a `commit` someone gives reaches the service, which refuses it, rather than being dropped.
const filesArg = z.array(z.looseObject({ repo: z.string().optional(), path: z.string() })).max(MAX_SOURCES);
const replacedArg = z.array(z.string()).max(MAX_SUPERSEDES);
const fieldArg = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);

function ok(value: object): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value as Record<string, unknown> };
}

function fail(err: unknown): CallToolResult {
  let code = "internal";
  let message = "internal error";
  if (err instanceof ToolError) [code, message] = [err.code, err.message];
  else if (err instanceof NoAccess) [code, message] = ["forbidden", err.message];
  else if (err instanceof IdentityError) [code, message] = ["unavailable", err.message];
  else if (err instanceof GitHubError) [code, message] = ["upstream", err.message];
  else process.stderr.write(`docsworth: ${(err as Error)?.stack ?? String(err)}\n`);
  const error = { error: { code, message } };
  return { isError: true, content: [{ type: "text", text: JSON.stringify(error) }], structuredContent: error };
}

const run = (fn: () => Promise<object>) => fn().then(ok, fail);


/** Claude Code prompts on every call to a tool carrying this, whatever the permission mode. */
export const REQUIRES_USER_INTERACTION = "anthropic/requiresUserInteraction";

/**
 * How many characters of a tool's result Claude Code gives the agent. Without it, one over 50,000 is saved to a file instead, and an agent
 * with no tool that reads files is given none of it.
 */
export const MAX_RESULT_CHARS = "anthropic/maxResultSizeChars";
/** Some 50,000 tokens, for a tool whose answer is as long as a page (`read`), or as every page there is (`list`, `stale`): past it, it's saved as before. */
export const LONG_RESULT = { _meta: { [MAX_RESULT_CHARS]: 200_000 } } as const;

/**
 * The MCP server over a KnowledgeService. `who` is the identity this server instance
 * serves (one per stdio process, one per session in the remote server): tools the
 * policy refuses it are disabled, so they drop out of its tools/list. Calls are checked
 * again in the service against the policy in force at call time.
 */
/** How often a session re-checks the policy with no calls coming in (a disabled tool's calls never reach a handler). */
export const POLICY_RESYNC_MS = 15_000;

export function createMcpServer(
  service: KnowledgeService,
  opts: {
    who?: Identity;
    whoami?: () => Promise<Identity>;
    resyncMs?: number;
    /** `http`: also the web app's tools (`docsworth serve`). */
    surface?: "stdio" | "http";
    /** Docsworth pro's commands when pro loads, for `ui_capabilities` (none otherwise). */
    proCommands?: readonly string[];
  } = {},
): McpServer {
  // Where the service is reached: in local mode, verify is a person's (the web app's), never an agent's.
  service.surface = opts.surface ?? "stdio";
  // In local mode the write tools say where a write lands (the folder) and who verifies (a person).
  const local = service.localMode();
  const writeText = <T extends { title: string; description: string }>(tool: keyof typeof LOCAL_WRITE_TOOLS, github: T): T => (local ? { ...github, ...LOCAL_WRITE_TOOLS[tool] } : github);
  const server = new McpServer({ name: "docsworth", version: PACKAGE_VERSION }, { instructions: local ? LOCAL_INSTRUCTIONS : INSTRUCTIONS });
  service.clientName = () => server.server.getClientVersion()?.name;
  // Every tool call passes here, those the SDK refuses before a handler runs included: one identity for
  // all of it, and the mark where GitHub can't confirm that one. So no tool can forget it. A request that
  // isn't a tool call by MCP's own schema (`arguments` that aren't an object, an id already in use) gets the
  // protocol's error instead of an answer: it says nothing of any page, so it has nothing to mark.
  const handle = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = ((schema: Parameters<typeof handle>[0], handler: Parameters<typeof handle>[1]) =>
    handle(
      schema,
      (schema as unknown) !== CallToolRequestSchema
        ? handler
        : (request, extra) =>
            takeCall(async () => {
              const result = (await handler(request, extra)) as CallToolResult;
              const outage = await service.outage();
              return outage ? marked(result, outage.since) : result;
            }),
    )) as typeof handle;
  const writeMeta = service.policy().require_human_approval ? { _meta: { [REQUIRES_USER_INTERACTION]: true } } : {};
  const registered = new Map<string, ReturnType<McpServer["registerTool"]>>();
  // Every tool is registered; the ones the policy refuses this identity are disabled, and
  // re-checked after each call so a policy change (config is re-read when it changes)
  // shows in tools/list. enable()/disable() send list_changed, so only toggle on a change.
  const enabled = new Map<string, boolean>();
  let approval = service.policy().require_human_approval;
  const sync = async () => {
    let who = opts.who;
    try {
      if (opts.whoami) who = await opts.whoami();
    } catch {
      /* identity unavailable now: keep the last list; calls are still checked */
    }
    const policy = service.policy();
    // The approval flag on the write tools follows the policy too.
    const meta = policy.require_human_approval;
    if (meta !== approval) {
      approval = meta;
      for (const name of WRITE_TOOLS) registered.get(name)?.update({ _meta: meta ? { [REQUIRES_USER_INTERACTION]: true } : {} });
    }
    for (const [name, tool] of registered) {
      // Without an identity only the global write switch can be applied.
      const refused = who ? toolRefusal(policy, service.org, name, who) : policy.writes === "disabled" && WRITE_TOOLS.has(name);
      const want = !refused;
      if (enabled.get(name) === want) continue;
      enabled.set(name, want);
      if (want) tool.enable();
      else tool.disable();
    }
  };
  const after = <T>(p: Promise<T>) => p.finally(() => sync().catch(() => {}));

  registered.set("search", server.registerTool(
    "search",
    {
      title: "Search knowledge",
      description: searchDescription(service.mirrorServed()),
      inputSchema: {
        query: z.string().min(1).describe("What you are looking for, in plain words"),
        type: z.enum(PAGE_TYPES).optional().describe("Only pages of this type"),
        owner_team: z.string().optional().describe("Only pages owned by this team slug"),
        applies_to: z.string().optional().describe("Only pages that apply to this, e.g. `service:payments`"),
        include_stale: z.boolean().optional().describe("Also return non-citable pages inline, labeled with `gate`"),
        limit: z.number().int().min(1).max(25).optional().describe("How many results at most; 8 by default"),
        snippets: z.enum(["markdown", "text"]).optional().describe("`text`: snippets as a reader sees the page, without markup. Default `markdown`"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => after(run(() => service.search(args))),
  ));

  registered.set("read", server.registerTool(
    "read",
    {
      title: "Read a page",
      description: readDescription(service.mirrorServed()),
      inputSchema: {
        id: idArg,
        include_stale: z
          .boolean()
          .optional()
          .describe("Also return the text of a page that isn't citable, labelled with `flags` and `gate_reason`. Only to update the page (polish, propose_edit, verify); never answer from it"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      ...LONG_RESULT,
    },
    (args) => after(run(() => service.read(args))),
  ));

  registered.set("list", server.registerTool(
    "list",
    {
      title: "List pages",
      description:
        "Browse the knowledge tree, one directory at a time, from the root map (index.md) down. Give `path` for a directory's index page, its own pages and its subdirectories, or `type` for every page of that type, wherever it is. With neither, lists the root. It isn't paged: every match you can see comes back at once, as its id, title, owner and whether it's `citable`, not its text: `read` an id for that. To find pages by what they say, use `search`; for those past their review date, `stale`.",
      inputSchema: {
        path: z.string().optional().describe("Directory under the knowledge root, e.g. `runbooks` or `services/payments`"),
        type: z.enum(PAGE_TYPES).optional().describe("Every page of this type, from every directory; `path` is then ignored, unless `fields` is given"),
        fields: z
          .record(z.string(), fieldArg)
          .optional()
          .describe("Only pages with these values, where a team keeps fields on a folder's pages (a collection): `{ \"severity\": \"sev1\" }`. `read` gives a page's as `fields`. A list matches where it has the value. Then every page that matches comes back, in every folder under `path`, each citable one with its `fields`. A name no collection has is refused, with those there are"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      ...LONG_RESULT,
    },
    (args) => after(run(() => service.list(args))),
  ));

  registered.set("stale", server.registerTool(
    "stale",
    {
      title: "Pages that need their owners",
      description:
        "List the pages that need their owners, to find what to re-verify or which team to ask about a page. First come the pages past their review SLA, never verified, or without a resolvable team owner, oldest due date first, each with its owning team and the reason: these can't be cited, so `search` and `read` leave their text out. Then come the pages whose text changed since they were verified (`reason: \"changed\"`), which can still be cited. Retired (deprecated) pages aren't listed. The owning team confirms a page with `verify`, or changes it with `propose_edit`. For pages on a subject, use `search` instead.",
      inputSchema: { owner_team: z.string().optional().describe("Only this team's pages: its slug exactly as pages give it, e.g. `platform`, not `@acme/platform`. An empty list means it has none you can see, or that no page has that slug") },
      annotations: { readOnlyHint: true, openWorldHint: false },
      ...LONG_RESULT,
    },
    (args) => after(run(() => service.stale(args))),
  ));

  registered.set("propose_edit", server.registerTool(
    "propose_edit",
    writeText("propose_edit", {
      title: "Propose an edit (opens a PR)",
      description:
        "Propose a change to a page by opening a pull request against the knowledge repo for the owning team to review. Never writes to the default branch. For a page that doesn't exist yet, use `draft_page`. To change a page's text, give one of: `edits` (exact old→new replacements, each `old` must match once), a new `body` (everything after the frontmatter, as `read` returns it; the frontmatter is kept), the full new `content`, frontmatter included, or `append` (a section added at the end of the page as it is now). `frontmatter` sets the page's title, type, status, review_every or description, names the files it describes (`sources`) or the pages it replaces (`supersedes`), says where its truth lives (`source_of_truth`), or gives its collection's `fields`, alone or with `edits`, `body` or `append`. id, owner_team, acl and last_verified cannot be changed here, and a page that isn't canonical can't be made canonical: only `verify`, by a member of its owning team, does that. To retire a page, set `frontmatter: { status: \"deprecated\" }`: a deprecated page is never cited, `search` lists it under `excluded`, and `stale` stops listing it. To rename or move the page, give `move_to`; to add images or PDFs, `attachments`; to add the change to an open PR you opened for this page, its `pr_number`. A page you drafted whose PR is still open can be told there what it replaces, and nothing else: give its `id`, that `pr_number` and `frontmatter.supersedes`.",
      inputSchema: {
        id: idArg,
        edits: z
          .array(z.object({ old: z.string().min(1), new: z.string() }))
          .optional()
          .describe("Exact replacements, applied in order"),
        body: z.string().optional().describe("Full replacement body: the page as `read` returns it in `content` (in `draft_content`, for a page marked `pending`), edited. The frontmatter is kept as it is"),
        content: z.string().optional().describe("Full replacement file content, frontmatter included"),
        append: z.string().optional().describe("Markdown added at the end of the page as it is now (on GitHub, on the default branch); the rest of the page is left as it is"),
        // Loose: a key outside these reaches the service, which refuses it by name
        // (`acl` among them), rather than being dropped or refused with zod's own words.
        frontmatter: z
          .looseObject({
            title: z.string().optional(),
            type: z.enum(PAGE_TYPES).optional(),
            status: z.enum(STATUSES).optional(),
            review_every: z.string().optional().describe("A period like 30d, 12w, 6m or 1y"),
            description: z.string().nullable().optional().describe("One line; null removes it"),
            source_of_truth: z.string().nullable().optional().describe("Where this page's truth lives, only as the user said: `page` (this page is the original), `code` (the files in `sources`), or the link where it's kept up to date. Leave it out if they haven't said. An email or a chat message is where a decision came from, so the page is the original. Everyone who can read the page sees the link. Null removes it"),
            sources: z.looseObject({ add: filesArg.optional(), remove: filesArg.optional() }).optional().describe("On GitHub: files that the page describes, or a folder it's about, to name (`add`) or to stop naming (`remove`), each as `path` from its repository's top, with `repo` (`owner/name`) where it isn't in the knowledge repository. Of the knowledge repository's own files, only those outside its pages' folder. Docsworth looks up the commit: the file as it stood on the page's `last_verified` day, so one that changed since is reported. Naming one doesn't check the page against it: `verify` does"),
            supersedes: z.looseObject({ add: replacedArg.optional(), remove: replacedArg.optional() }).optional().describe("Ids of the pages this one replaces, when the user says it does, to list (`add`) or to stop listing (`remove`): once this page is canonical, agents given one of those are told to read this one first. Each must be a page you can see that this page's readers can too: `internal`, or this page's own `acl`. Those pages aren't changed"),
            // Said by its type, and refused by the service, in whose words any other key is.
            fields: z.union([z.record(z.string(), fieldArg.nullable()), z.unknown()]).optional().describe("Values for the fields of the collection the page is in (`read` gives those it has as `fields`), each by its name; null removes one. The others stay as they are. One that doesn't fit is refused, with what does. Only what the user or your source said: never a guess"),
          })
          .optional()
          .describe("Fields to set in the page's frontmatter as it is now (on GitHub, on the default branch). Only these; the rest of the frontmatter is kept byte for byte"),
        reason: z.string().min(1).describe("Why this change is needed; goes in the PR description. A folder with no GitHub repository doesn't keep it"),
        draft: z.boolean().optional().describe("Open as a draft PR. Changes nothing in a folder with no GitHub repository"),
        move_to: z
          .string()
          .optional()
          .describe("A new path for the page under the knowledge root, e.g. `runbooks/database/failover.md`. One change moves its file and its attachments and rewrites the links to them in pages you can see; the page keeps its id. Alone or with a change to the text"),
        attachments: z
          .array(z.object({ name: z.string(), data: z.string() }))
          .optional()
          .describe("Images or PDFs saved in the page's `<stem>.assets/` directory in the same change, each linked from the page as it will be: `name` (lowercase letters, digits, `-` and `_`, ending .png, .jpg, .jpeg, .gif, .webp or .pdf) and `data` (base64). At most 10, 5 MiB each and 10 MiB in all. No SVG; a JPEG or WebP carrying location metadata is refused"),
        pr_number: z
          .number()
          .int()
          .min(1)
          .max(1e9)
          .optional()
          .describe("On GitHub: add this change as a new commit to an open PR you opened with propose_edit for this page (and nothing else), instead of opening another; or, with `body` alone or `frontmatter.supersedes` alone, to your open draft PR that adds this page. There `body` can only replace a text that you wrote in this session and nobody has changed since"),
        polish: z
          .boolean()
          .optional()
          .describe(
            "A polish: restructure and reword only. The server refuses it if the frontmatter, any code block, inline code, link, URL, number with its unit, or count of not/never/must/should/only changes, or, where it can match the words, if numbered steps, \"A, then B\" or a condition's action change order",
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      ...writeMeta,
    }),
    (args) => after(run(() => service.proposeEdit(args))),
  ));

  registered.set("verify", server.registerTool(
    "verify",
    writeText("verify", {
      title: "Verify a page (owner only)",
      description:
        "For members of the page's owning team: confirm the page is still true, as you read it: `read` it in this session first (with include_stale where it isn't citable), since on GitHub only that text is verified. For a canonical page it records the verification at once, with no PR, on the `docsworth/verifications` branch (never the default branch): who, today's date and the default branch's commit. The page's review date is renewed from then on, and `recorded` links the record. For a draft it opens a PR that makes it canonical and sets last_verified to today, so agents can cite it once that PR is merged; it looks first for a verify PR open on the page, and where it finds one it opens no other and names that one; a deprecated page is refused. Both are refused, with nothing written, where the default branch's page isn't the text `read` last gave you: do what the refusal says, read the page again, and have the change checked before you verify it. Either way it moves each of the page's `sources` (the files it describes) to the commit its repository's default branch is at now, and says whether each file changed since. Nothing else on the page changes. Use it once someone on the team has checked the page against what it describes. If anything in it is wrong, use `propose_edit` instead (it can't set last_verified), and verify once that's merged. Anyone else is refused: `read` and `stale` name the team to ask.",
      inputSchema: {
        id: idArg,
        version: z.string().regex(/^[0-9a-f]{40}$/).optional().describe("An agent leaves this out: verify covers the text this session last read, and over stdio one you send isn't taken. The web app sends the page's version as it read it (`ui_page`'s `version`): there local mode needs it, and refuses another; on GitHub verify refuses where the default branch's file isn't it"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      ...writeMeta,
    }),
    (args) => after(run(() => service.verify(args))),
  ));

  registered.set("draft_page", server.registerTool(
    "draft_page",
    writeText("draft_page", {
      title: "Draft a new page (opens a PR)",
      description:
        "Create a new knowledge page as a draft pull request for its owning team to review. Never writes to the default branch. `search` for the subject first: to change or add to a page that exists, use `propose_edit`. Returns the page's `id` and `path`, and the PR's `pr_url` and `pr_number`. The page is `status: draft`, so it can't be cited until, once merged, a member of its owning team verifies it and that verify PR is merged, which makes it canonical. With `verified: true`, from a member of the owning team who has read the whole body as sent and said it's true, the page is opened `status: canonical` instead, in a PR titled `New page:` that says so: merging it makes the page citable at once. To put several pages for one team and audience in one PR, give each after the first the `pr_number` the first returned: the page is added to that PR, which must be your own open draft PR of pages with the same `owner_team`, `acl` and `verified` (at most 20 files in a PR). The server picks its id and file name from the title: its whole words, up to 40 characters, numbered `-2`, `-3` when a page or an open draft has the name, so lead the title with the words that name the page. It lands in the type's directory (runbooks/, services/, guides/, policies/) or `dir`, where CODEOWNERS must assign `owner_team`. Where CODEOWNERS routes that directory by file name (`runbooks/payments-*`) and gives the plain name to another team, the server tries one starting `<owner_team>-`.",
      inputSchema: {
        type: z.enum(["runbook", "service", "guide", "policy"]).describe("The page type; ADRs are written by hand"),
        title: z.string().min(1).describe("One line"),
        owner_team: z.string().min(1).describe("The team slug that owns the page, e.g. `platform`"),
        acl: z.string().optional().describe("`internal` (the default) or a team you're on"),
        dir: z.string().optional().describe("Directory under the knowledge root, e.g. `runbooks` or `services/payments`"),
        description: z.string().optional().describe("One line, used in search"),
        body: z.string().min(1).describe("The page's markdown, after the frontmatter. Open by saying what the page is for, or when to use it. Then only what its reader needs to act or decide, each thing said once: link what another page or the code already says. People skip long pages"),
        supersedes: z
          .array(z.string())
          .max(MAX_SUPERSEDES)
          .optional()
          .describe("Ids of the pages this one replaces, when the user says it does: once this page is canonical, agents given one of those are told to read this one first. Each must be a page you can see that this page's readers can too: `internal`, or this page's own `acl`. Those pages aren't changed"),
        sources: filesArg.optional().describe("On GitHub: the files that this page describes (a deploy script, a config), or a folder it's about (a service's), each as `path` from its repository's top, with `repo` (`owner/name`) where it isn't in the knowledge repository; 20 at most. Of the knowledge repository's own files, only those outside its pages' folder. Docsworth looks up the commit, so that `read` can say when one has changed since. Each must be a file or a folder you can read on its repository's default branch. A folder changes when anything in it does, so name files where the page is about those. Naming one doesn't check the page against it: verifying the page does. With `verified`, only files the user has checked it against"),
        source_of_truth: z.string().optional().describe("Where this page's truth lives, only as the user said: `page` (this page is the original), `code` (the files in `sources`), or the link where it's kept up to date. Leave it out if they haven't said. An email or a chat message is where a decision came from, so the page is the original. Everyone who can read the page sees the link"),
        fields: z.record(z.string(), fieldArg).optional().describe("Values for the fields that the pages of its folder have, where a team keeps some (a collection), each by its name: an incident's severity, say. `read` of a page beside it shows which there are. One that doesn't fit is refused, with what does. Only what the user or your source said: never a guess"),
        source_url: z.string().optional().describe("Where the content came from (an http or https URL)"),
        reason: z.string().min(1).describe("Why this page is needed; goes in the PR description. A folder with no GitHub repository doesn't keep it"),
        draft: z.boolean().optional().describe("Open as a draft PR (the default). Not with `pr_number`. Changes nothing in a folder with no GitHub repository"),
        verified: z
          .boolean()
          .optional()
          .describe("Only when the user is on `owner_team`, has read the whole body as you send it, and said it's true: the page opens canonical, so merging its PR makes it citable. Refused for anyone else, and in a folder with no GitHub repository"),
        pr_number: z.number().int().min(1).max(1e9).optional().describe("On GitHub: add the page to this open draft PR of yours (the `pr_number` an earlier `draft_page` returned), whose pages have the same `owner_team`, `acl` and `verified`"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      ...writeMeta,
    }),
    (args) => after(run(() => service.draftPage(args))),
  ));

  // The same words in both modes: what it does is the same, and the answer says what became of it.
  registered.set("report_problem", server.registerTool(
    "report_problem",
    {
      title: "Report a problem with a page",
      description:
        "Tell the team that owns a page that something on it is wrong, or that a step of it failed, when you don't know the fix. When you do, use `propose_edit` instead. Not for a question, or for a page that's only past its review date. Ask the user first, and show them the text: the team sees the report under the user's name, marked as written by an agent. It's kept with the page's comments: the page isn't changed, no pull request is opened and nobody is messaged. Until someone resolves it in the web app, `read` says that a problem is reported with the page (`problem_reported`: how many and since when, never the text), and the page can still be cited. Returns `reported_at` and a `message` for the user. The same text again while it's open adds nothing: the answer is the first's, with `already_reported`.",
      inputSchema: {
        id: idArg,
        text: z.string().min(1).describe(`What was tried, at which step, and what happened instead, in at most ${REPORT_MAX.toLocaleString("en")} characters. Leave out passwords, tokens and customers' data: on GitHub it stays in the repository's history`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      ...writeMeta,
    },
    (args) => after(run(() => service.reportProblem(args))),
  ));

  registered.set("check_pr", server.registerTool(
    "check_pr",
    {
      title: "Check a Docsworth pull request",
      description:
        "Check a pull request that `propose_edit`, `verify` or `draft_page` opened, for a knowledge base on GitHub: whether it's open, merged or closed, its reviews, and the page it touches. Use it to follow up on a proposal before acting on it: before `verify` after an edit, or before proposing the same change again. A PR without a Docsworth PR's shape (its branch, base and files), or one touching a page you can't see, is reported as not found, the same as a number with no PR. The shape isn't proof of who opened it: check the number your own write returned. An open verify PR is `outdated` when merging it now would make citable text its verifier didn't read (the page changed on the default branch since it opened, or the PR did): it should be closed, and the page verified again.",
      inputSchema: { pr_number: z.number().int().min(1).max(1e9).describe("The `pr_number` that `propose_edit`, `verify` or `draft_page` returned") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => after(run(() => service.checkPr(args))),
  ));

  // The web app's views: only on `docsworth serve` sessions, never on an agent's stdio server.
  if (opts.surface === "http") {
    const view = { readOnlyHint: true, openWorldHint: false } as const;
    registered.set("ui_capabilities", server.registerTool(
      "ui_capabilities",
      { title: "Capabilities", description: "For the Docsworth web app: who is served, in which mode, and whether writes would work.", inputSchema: { with_acl: z.string().optional().describe("A team a new page is to be for: its own collections too") }, annotations: view },
      (args) => after(run(() => service.uiCapabilities({ ...args, proCommands: opts.proCommands }))),
    ));
    registered.set("ui_overview", server.registerTool(
      "ui_overview",
      {
        title: "Overview",
        description: "For the Docsworth web app: counts of the caller's visible pages, by team, with what is due soon, what is stale, what changed recently, the drafts and the longest pages the caller's teams own, and the pages with open comments.",
        inputSchema: {
          list_limit: z.number().int().min(1).max(1000).optional().describe("At most this many of each list: the most pressing first"),
          due_all: z.boolean().optional().describe("Pages due for review soon of every audience, not only internal ones"),
          stale_all: z.boolean().optional().describe("In `stale`, the pages past their review date or unowned of every audience, not only internal ones"),
          recent_all: z.boolean().optional().describe("Recently changed pages of every audience, not only internal ones"),
          changed_all: z.boolean().optional().describe("In `stale`, the pages that changed since they were verified of every audience, not only internal ones"),
          drafts_all: z.boolean().optional().describe("The drafts the caller's teams own of every audience, not only internal ones"),
          comments_all: z.boolean().optional().describe("Open comments of every audience, not only everyone's on internal pages"),
          long_all: z.boolean().optional().describe("The longest pages the caller's teams own of every audience, not only internal ones"),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiOverview(args))),
    ));
    registered.set("ui_graph", server.registerTool(
      "ui_graph",
      {
        title: "Link graph",
        description: "For the Docsworth web app: the caller's visible pages and the links between them, one team's, or one page's neighbours.",
        inputSchema: {
          owner_team: z.string().optional().describe("Only this team's pages"),
          max_nodes: z.number().int().min(1).max(500).optional().describe("At most this many pages: the most-linked ones"),
          around: idArg.optional().describe("Only this page and the visible pages it links to or that link to it"),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiGraph(args))),
    ));
    registered.set("ui_tree", server.registerTool(
      "ui_tree",
      {
        title: "Folder",
        description: "For the Docsworth web app's sidebar: one folder of the visible pages, its subfolders by name, and how many pages `with_acl` left out.",
        inputSchema: {
          path: z.string().optional().describe("A folder under the knowledge root; the root when left out"),
          with_acl: z.string().optional().describe("Only internal pages and this audience's"),
          current: idArg.optional().describe("The page being read: kept whatever `with_acl` says"),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiTree(args))),
    ));
    registered.set("ui_pages", server.registerTool(
      "ui_pages",
      {
        title: "All pages",
        description: "For the Docsworth web app's index: the caller's visible pages, filtered and sorted, each with the date git last changed it.",
        inputSchema: {
          type: z.enum(PAGE_TYPES).optional(),
          owner_team: z.string().optional(),
          applies_to: z.string().optional().describe("Only pages that carry this label (`applies_to`), exactly"),
          status: z.enum(["canonical", "draft", "deprecated", "overdue", "due_soon"]).optional(),
          path: z.string().optional().describe("Only pages in this folder under the knowledge root, and below it"),
          sort: z.enum(["title", "changed", "due"]).optional(),
          limit: z.number().int().min(1).max(1000).optional(),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiPages(args))),
    ));
    const listArgs = {
      all: z.boolean().optional().describe("Those of every audience the caller is in, not only everyone's"),
      limit: z.number().int().min(1).max(1000).optional(),
    };
    registered.set("ui_folder", server.registerTool(
      "ui_folder",
      {
        title: "A folder's page",
        description: "For the Docsworth web app: a folder's index page, its subfolders by name, and its other visible pages with their descriptions. Without `all`, those of internal pages and the index page's audience, with how many that leaves out. A collection's folder: its pages with their fields, as a table or a board.",
        inputSchema: {
          path: z.string().optional().describe("A folder under the knowledge root; the root when left out"),
          ...listArgs,
          view: z.string().max(4000).optional().describe("How a collection is shown, as the app's address has it"),
          where: z.record(z.string(), z.string()).optional().describe("More filters of a collection, each by a value: one its answer offered, or one that's typed"),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiFolder(args))),
    ));
    registered.set("ui_tasks", server.registerTool(
      "ui_tasks",
      {
        title: "Open tasks",
        description: "For the Docsworth web app: the visible pages with an unticked task, those with a late one first (its text says `by` or `due` and a day that is past), then the last changed, each with its first few tasks and how many it has. Without `all`, internal pages that name no team's page only, with how many pages that leaves out. `unread` counts the pages not looked through yet: ask again to go on.",
        inputSchema: listArgs,
        annotations: view,
      },
      (args) => after(run(() => service.uiTasks(args))),
    ));
    registered.set("ui_dead_links", server.registerTool(
      "ui_dead_links",
      {
        title: "Links that lead to no page you can see",
        description: "For the Docsworth web app: the pages the caller's teams own whose text, as the caller is shown it, reads `[restricted page]` in place of a link, the last changed first, each with the words around the first few and how many there are. A page the caller can't see and one that isn't there read the same. Without `all`, internal pages that name no team's page only, with how many pages that leaves out. `unread` counts the pages not looked through yet: ask again to go on.",
        inputSchema: listArgs,
        annotations: view,
      },
      (args) => after(run(() => service.uiDeadLinks(args))),
    ));
    registered.set("ui_source_changes", server.registerTool(
      "ui_source_changes",
      {
        title: "Pages whose source changed",
        description: "For the Docsworth web app: the pages the caller's teams own that a file or folder they name in `sources` has changed on since the commit they name, the one that has waited longest first, each with how many changed and since when, by GitHub's record of the branch; `waiting` is null where GitHub doesn't say, and isn't there in a folder with no GitHub repository. No file is named: `ui_sources` does that, for one page. Without `all`, internal pages that name no team's page only, with how many pages that leaves out. `unchecked` counts the sources GitHub gave no answer for.",
        inputSchema: listArgs,
        annotations: view,
      },
      (args) => after(run(() => service.uiSourceChanges(args))),
    ));
    registered.set("ui_link_check", server.registerTool(
      "ui_link_check",
      {
        title: "Check links",
        description: "For the Docsworth web app's editor: which of `paths` are no page the caller can see (`none`), whether or not one is there, and how many are pages of another audience than everyone's or `with_acl` (`others`).",
        inputSchema: {
          paths: z.array(z.string().max(2000)).max(MAX_LINK_PATHS).describe("Repo paths the links being written lead to"),
          with_acl: z.string().optional().describe("The audience of the page they're on"),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiLinkCheck(args))),
    ));
    registered.set("ui_my_changes", server.registerTool(
      "ui_my_changes",
      {
        title: "Your open changes",
        description: "For the Docsworth web app: the open Docsworth pull requests the caller opened, by page, kind, number, link and date; in a folder, the drafts waiting on other teams. Without `all`, those about internal pages only, with how many that leaves out. With `reviews`, also the pull requests others opened on pages the caller's teams own.",
        inputSchema: {
          ...listArgs,
          reviews: z.boolean().optional().describe("Also those waiting for the caller's review, as `reviews`"),
          reviews_all: z.boolean().optional().describe("`all`, for `reviews`"),
          reviews_limit: z.number().int().min(1).max(1000).optional().describe("`limit`, for `reviews`"),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiMyChanges(args))),
    ));
    registered.set("ui_filters", server.registerTool(
      "ui_filters",
      {
        title: "Filters",
        description: "For the Docsworth web app's filters and popular labels: the labels (`applies_to`) the visible pages carry, each with how many pages, the folders they're in, and why there are no change dates, if there are none. Without `all`, of internal pages only, with how many labels and folders that leaves out.",
        inputSchema: { all: z.boolean().optional().describe("Those of every visible page, a team's too") },
        annotations: view,
      },
      (args) => after(run(() => service.uiFilters(args))),
    ));
    registered.set("ui_titles", server.registerTool(
      "ui_titles",
      {
        title: "Titles",
        description: "For the Docsworth web app's recent, starred and watched pages, and its tree's filter: the visible pages among `ids` (every visible page without it), by title and path, and how many `with_acl` left out.",
        inputSchema: {
          ids: z.array(z.string().min(1).max(200)).max(MAX_TITLE_IDS).optional().describe("Page ids the browser kept; one that isn't a page the caller can see is left out, unsaid"),
          with_acl: z.string().optional().describe("Only internal pages and this audience's"),
          current: idArg.optional().describe("The page being read: kept whatever `with_acl` says"),
          changes: z.boolean().optional().describe("Add each page's version, and the date git last changed it"),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiTitles(args))),
    ));
    registered.set("ui_backlinks", server.registerTool(
      "ui_backlinks",
      {
        title: "Linked from",
        description: "For the Docsworth web app: the visible pages that link to a page. Without `all`, only internal ones and those of the page's own audience.",
        inputSchema: { id: idArg, all: z.boolean().optional() },
        annotations: view,
      },
      (args) => after(run(() => service.uiBacklinks(args))),
    ));
    registered.set("ui_links_out", server.registerTool(
      "ui_links_out",
      {
        title: "Links to",
        description: "For the Docsworth web app: the visible pages, attachments and sites a page's text links to. Without `all`, only internal pages and those of the page's own audience.",
        inputSchema: { id: idArg, all: z.boolean().optional() },
        annotations: view,
      },
      (args) => after(run(() => service.uiLinksOut(args))),
    ));
    registered.set("ui_related", server.registerTool(
      "ui_related",
      {
        title: "Related pages",
        description: "For the Docsworth web app: the visible pages that share an `applies_to` label with a page, or link to, or are linked from, the same pages. Without `all`, only internal ones and those of the page's own audience.",
        inputSchema: { id: idArg, all: z.boolean().optional() },
        annotations: view,
      },
      (args) => after(run(() => service.uiRelated(args))),
    ));
    registered.set("ui_history", server.registerTool(
      "ui_history",
      {
        title: "Page history",
        description: "For the Docsworth web app: the commits that changed a page's file (date, author and sha, no subject), or, as the caller may see them, with `commit` that change's two sides, with `from` and `commit` the page as each left it, and with `at` the page as that commit left it.",
        inputSchema: {
          id: idArg,
          commit: z.string().optional().describe("A full commit sha from the page's list"),
          from: z.string().optional().describe("With `commit`: another sha from the list, to compare with"),
          at: z.string().optional().describe("Alone: a sha from the list, for the page as it left it"),
          limit: z.number().int().min(1).max(100).optional(),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiHistory(args))),
    ));
    registered.set("ui_restore", server.registerTool(
      "ui_restore",
      {
        title: "Restore an old version",
        description:
          "For the Docsworth web app: propose putting a page's text, title and description back to what a commit in its history left, through propose_edit: a pull request, or, in local mode, a draft. Never a verification. Refused where the page changed since `version`, or where the caller isn't shown the whole of that version.",
        inputSchema: {
          id: idArg,
          at: z.string().describe("The version's commit: a sha from the page's list (`ui_history`)"),
          reason: z.string().min(1).describe("Why it should come back"),
          version: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).describe("The page's version as you were shown it (`ui_history`'s `now`)"),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        ...writeMeta,
      },
      (args) => after(run(() => service.uiRestore(args))),
    ));
    registered.set("ui_move_folder", server.registerTool(
      "ui_move_folder",
      {
        title: "Move a folder",
        description:
          "For the Docsworth web app: move every page under `from` that the caller can see to `to`, with its attachments, and rewrite the links to them, as one pull request, or, in local mode, in the folder. Without `seen`, or where it no longer matches, nothing is written: the answer says what would move and what stops it. Without `all`, that names internal pages only and counts the rest.",
        inputSchema: {
          from: z.string().describe("A folder under the knowledge root"),
          to: z.string().describe("Its new path under the knowledge root"),
          reason: z.string().optional().describe("Why it moves; needed to move it"),
          all: z.boolean().optional().describe("Name the pages of every audience the caller is in, not only everyone's"),
          seen: z.string().regex(/^[0-9a-f]{64}$/).optional().describe("The preview's `seen`: move exactly what it showed"),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        ...writeMeta,
      },
      (args) => after(run(() => service.uiMoveFolder(args))),
    ));
    registered.set("ui_comments", server.registerTool(
      "ui_comments",
      {
        title: "Comments",
        description:
          "For the Docsworth web app: what people wrote under a page, as the caller may see it, from the server's clone (or the folder), with a fetch started in the background. Without `all`, only comments that add nothing to the page's own audience; the rest are counted in `others`. Never an agent's: comments aren't reviewed and aren't knowledge.",
        inputSchema: { id: idArg, all: z.boolean().optional() },
        annotations: view,
      },
      (args) => after(run(() => service.uiComments(args))),
    ));
    registered.set("ui_for_you", server.registerTool(
      "ui_for_you",
      {
        title: "For you",
        description:
          "For the Docsworth web app: the comments that are for the caller, by page, as they may see them: those that name them, answers in threads they're in, and open threads on their teams' pages. Which page, who and when, never a text. Without `all`, only what adds nothing to an internal page's audience; the rest are opaque marks in `others`. Never an agent's: comments aren't reviewed and aren't knowledge.",
        inputSchema: { all: z.boolean().optional() },
        annotations: view,
      },
      (args) => after(run(() => service.uiForYou(args))),
    ));
    registered.set("ui_comment", server.registerTool(
      "ui_comment",
      {
        title: "Comment",
        description:
          "For the Docsworth web app: a person's comment on a page added, edited, deleted, resolved or reopened, on a branch of its own with no pull request, or in the folder in local mode. A change to a thread is refused once the thread has changed since `seen`.",
        inputSchema: {
          id: idArg,
          action: z.enum(COMMENT_ACTIONS),
          text: z.string().optional().describe("`add` and `edit`: the comment, in markdown"),
          reply_to: z.string().optional().describe("`add`: the thread's first comment"),
          on: z
            .strictObject({ version: z.string(), exact: z.string(), before: z.string(), after: z.string() })
            .optional()
            .describe("`add`, for a new thread: the words of the page it's on and what's either side of them, as the page shows them, and the page's `version` as `ui_page` gave it"),
          problem: z.boolean().optional().describe("`add`, for a new thread: it reports a problem with the page"),
          comment: z.string().optional().describe("All but `add`: the comment to change"),
          seen: z.string().optional().describe("All but `add`: the thread's `seen`, as `ui_comments` gave it"),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        ...writeMeta,
      },
      (args) => after(run(() => service.uiComment(args))),
    ));
    registered.set("ui_followed", server.registerTool(
      "ui_followed",
      {
        title: "It worked",
        description:
          "For the Docsworth web app: a person says that they followed a page's steps as the page is now, and it worked; or takes that back. Kept beside the page's comments, with no pull request, and shown beside its date. It verifies nothing: the page's status and review date stay as they are.",
        inputSchema: { id: idArg, version: z.string().describe("The page's `version`, as `ui_page` gave it"), undo: z.boolean().optional().describe("Take it back") },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        ...writeMeta,
      },
      (args) => after(run(() => service.uiFollowed(args))),
    ));
    registered.set("ui_byline", server.registerTool(
      "ui_byline",
      {
        title: "Byline",
        description: "For the Docsworth web app: when a page last changed and by whom, when it was created, and who has changed it, as far as its history says.",
        inputSchema: { id: idArg },
        annotations: view,
      },
      (args) => after(run(() => service.uiByline(args))),
    ));
    registered.set("ui_gone", server.registerTool(
      "ui_gone",
      {
        title: "Files that are gone",
        description: "For the Docsworth web app: files in the repository a page names that existed when it last changed and are gone now.",
        inputSchema: { id: idArg },
        annotations: view,
      },
      (args) => after(run(() => service.uiGone(args))),
    ));
    registered.set("ui_since_verified", server.registerTool(
      "ui_since_verified",
      {
        title: "Changed since it was verified",
        description: "For the Docsworth web app: which files of the repository a page names changed since the page was verified, each with its commits and the last one's day, or why that can't be told.",
        inputSchema: { id: idArg },
        annotations: view,
      },
      (args) => after(run(() => service.uiSinceVerified(args))),
    ));
    registered.set("ui_sources", server.registerTool(
      "ui_sources",
      {
        title: "Sources",
        description: "For the Docsworth web app: whether each file a page's `sources` names changed since its pin, read with the caller's own GitHub token, or in a folder with no GitHub repository from its own checkout.",
        inputSchema: { id: idArg },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      (args) => after(run(() => service.uiSources(args))),
    ));
    registered.set("ui_source_change", server.registerTool(
      "ui_source_change",
      {
        title: "What changed in a source",
        description: "For the Docsworth web app: one file of a page's `sources` as it was at its pin and as it is now, read as `ui_sources` reads it, or why it can't be shown.",
        inputSchema: { id: idArg, source: z.number().int().min(0).max(MAX_SOURCES - 1).describe("Its place in the list `ui_sources` gave, from 0") },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      (args) => after(run(() => service.uiSourceChange(args))),
    ));
    registered.set("ui_search", server.registerTool(
      "ui_search",
      {
        title: "Search as you type",
        description:
          "For the Docsworth web app: search for a person typing, with the last word completed, one typo forgiven in a word of five or more, and \"quoted phrases\". Results from `offset`, each with the ranges of its title and snippet to mark and the headings up to where it matched; `total` rows in all.",
        inputSchema: {
          query: z.string().min(1).describe("What the person typed"),
          type: z.enum(PAGE_TYPES).optional().describe("Only pages of this type"),
          owner_team: z.string().optional().describe("Only pages owned by this team slug"),
          applies_to: z.string().optional().describe("Only pages that carry this label (`applies_to`), exactly"),
          folder: z.string().optional().describe("Only pages in this folder under the knowledge root, and below it"),
          changed_within: z.enum(Object.keys(CHANGED_WITHIN) as [ChangedWithin, ...ChangedWithin[]]).optional().describe("Only pages git last changed this recently; refused where there are no change dates"),
          include_stale: z.boolean().optional().describe("Also drafts and pages past review, labelled with `gate`"),
          limit: z.number().int().min(1).max(100).optional().describe("At most this many results (default 25)"),
          offset: z.number().int().min(0).max(1_000_000).optional().describe("Skip this many results: `next_offset` from the last page"),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiSearch(args))),
    ));
    registered.set("ui_page", server.registerTool(
      "ui_page",
      {
        title: "Page",
        description: "For the Docsworth web app: a page as `read` shows it, with the ids of the visible pages it links to and the pages that replace it.",
        inputSchema: {
          id: idArg,
          all: z.boolean().optional().describe("Also name the pages that replace it for other audiences, which counts as reading them"),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiPage(args))),
    ));
    registered.set("ui_link_targets", server.registerTool(
      "ui_link_targets",
      {
        title: "Link targets",
        description: "For the Docsworth web app's editor: the visible pages a link may name from page `id` (internal ones and the page's own audience), or from a new page (internal ones), by title.",
        inputSchema: { id: idArg.optional().describe("The page being edited; omit for a new page") },
        annotations: view,
      },
      (args) => after(run(() => service.uiLinkTargets(args))),
    ));
    registered.set("ui_templates", server.registerTool(
      "ui_templates",
      {
        title: "Page templates",
        description: "For the Docsworth web app's Capture form: the repository's own page templates (.knowledge/templates/).",
        inputSchema: {},
        annotations: view,
      },
      () => after(run(() => service.uiTemplates())),
    ));
    registered.set("ui_copy_links", server.registerTool(
      "ui_copy_links",
      {
        title: "A copy's links",
        description: "For the Docsworth web app: a new page's text, copied from a page or a template, its links written for where a page of `type` in `dir` would be.",
        inputSchema: {
          path: z.string().min(1).max(1000).describe("The path the text's links are written from, from the repository's root: the copied page's as it was read, or the template's"),
          type: z.enum(["runbook", "service", "guide", "policy"]),
          dir: z.string().optional().describe("Directory under the knowledge root; the type's own without it"),
          body: z.string().describe("The markdown, its links as they'd be written at `path`"),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiCopyLinks(args))),
    ));
    registered.set("ui_page_prs", server.registerTool(
      "ui_page_prs",
      {
        title: "Open pull requests on a page",
        description: "For the Docsworth web app: the open Docsworth pull requests that change page `id`, by number, link, kind, opener and date.",
        inputSchema: { id: idArg },
        annotations: view,
      },
      (args) => after(run(() => service.uiPagePrs(args))),
    ));
    registered.set("ui_attachment", server.registerTool(
      "ui_attachment",
      {
        title: "Attachment",
        description: "For the Docsworth web app: an image or PDF a page links to, from beside the page (base64, with its MIME type).",
        inputSchema: {
          id: idArg,
          src: z.string().min(1).max(300).describe("A link or image destination exactly as the page writes it"),
          pr_number: z.number().int().min(1).max(1e9).optional().describe("Your own open Docsworth PR on the page: the file as its head has it, for its version of the page"),
        },
        annotations: view,
      },
      // The bytes once, in structuredContent: the text says what came, without them.
      (args) =>
        after(
          service.uiAttachment(args).then((v) => ({ ...ok(v), content: [{ type: "text" as const, text: JSON.stringify({ ...v, data: `<${v.size} bytes of base64 in structuredContent>` }) }] }), fail),
        ),
    ));
    // Local mode alone (the registry's `local`): GitHub mode's tools are as they were.
    if (local)
      registered.set("ui_discard", server.registerTool(
        "ui_discard",
        {
          title: "Discard a waiting change (owner only)",
          description:
            "For the Docsworth web app, in local mode: for members of the page's owning team, discard the change waiting on a page, so its verified version (`ui_page`'s `verified`) is the page again. Only at the versions shown: `version` is `ui_page`'s, `verified_version` its `verified.version`. Files the change attached stay.",
          inputSchema: {
            id: idArg,
            version: z.string().regex(/^[0-9a-f]{40}$/).describe("The page's version as you read it (`ui_page`'s `version`)"),
            verified_version: z.string().regex(/^[0-9a-f]{40}$/).describe("Its verified version's, as you read it (`ui_page`'s `verified.version`)"),
          },
          annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
          ...writeMeta,
        },
        (args) => after(run(() => service.discard(args))),
      ));
    registered.set("ui_pr_page", server.registerTool(
      "ui_pr_page",
      {
        title: "Page in your PR",
        description: "For the Docsworth web app: a page as your own open Docsworth PR has it, shown as ui_page shows it, to edit that version.",
        inputSchema: { id: idArg, pr_number: z.number().int().min(1).max(1e9) },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      (args) => after(run(() => service.uiPrPage(args))),
    ));
  }

  // Shown in Claude Code as /Docsworth:polish. A prompt is only text for the agent; the
  // guard that matters runs in propose_edit, whatever the agent was told.
  server.registerPrompt(
    "polish",
    {
      title: "Polish a page",
      description: "Restructure and tighten a page, keeping its code, links, numbers and negations, and open a PR for its owners",
      argsSchema: { id: idArg },
    },
    ({ id }) => ({ messages: [{ role: "user", content: { type: "text", text: polishPrompt(id, local) } }] }),
  );

  // The first list, before any client can ask for it. Registered tools start enabled.
  for (const name of registered.keys()) enabled.set(name, true);
  const policy = service.policy();
  for (const [name, tool] of registered) {
    const refused = opts.who ? toolRefusal(policy, service.org, name, opts.who) : policy.writes === "disabled" && WRITE_TOOLS.has(name);
    if (refused) {
      tool.disable();
      enabled.set(name, false);
    }
  }
  // Calls to a disabled tool are refused by the SDK before any handler runs, so a session
  // with every tool disabled would never re-check. A timer keeps the list current anyway.
  const timer = setInterval(() => void sync().catch(() => {}), opts.resyncMs ?? POLICY_RESYNC_MS);
  timer.unref();
  const close = server.server.onclose;
  server.server.onclose = () => {
    clearInterval(timer);
    close?.();
  };
  return server;
}
