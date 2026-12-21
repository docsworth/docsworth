import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { GitHubError } from "../github.js";
import { NoAccess } from "../errors.js";
import { IdentityError } from "../identity.js";
import type { Identity } from "../acl.js";
import { toolRefusal } from "../policy.js";
import { PAGE_TYPES, STATUSES } from "../schema.js";
import { WRITE_TOOLS } from "../tool-registry.js";
import { type KnowledgeService, ToolError } from "../service.js";
import { PACKAGE_VERSION } from "../version.js";
import { INSTRUCTIONS, LOCAL_INSTRUCTIONS, LOCAL_WRITE_TOOLS, polishPrompt, readDescription, searchDescription } from "./text.js";

const idArg = z.string().min(1).describe("Stable page id, e.g. `rb-deploy-prod`");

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
        limit: z.number().int().min(1).max(25).optional(),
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
    },
    (args) => after(run(() => service.read(args))),
  ));

  registered.set("list", server.registerTool(
    "list",
    {
      title: "List pages",
      description:
        "Browse the knowledge tree from the root map (index.md) down. Give `path`, a directory relative to the knowledge root, for its index page, its pages and its subdirectories; or `type` for every page of that type, wherever it is (given both, `type` is used). With no arguments, lists the root. Returns each page's id, title, owner and whether it's `citable`, not its text: `read` an id for that. To find pages by what they say, use `search`.",
      inputSchema: {
        path: z.string().optional().describe("Directory under the knowledge root, e.g. `runbooks` or `services/payments`"),
        type: z.enum(PAGE_TYPES).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => after(run(() => service.list(args))),
  ));

  registered.set("stale", server.registerTool(
    "stale",
    {
      title: "Stale or unowned pages",
      description:
        "List the pages that need their owners: past their review SLA, never verified, or without a resolvable team owner, oldest due date first, each with its owning team and the reason. Use it to find what to re-verify, or which team to ask about a page; `owner_team` narrows it to one team. None of these can be cited, so `search` and `read` leave their text out; retired (deprecated) pages aren't listed. The owning team confirms a page with `verify`, or changes it with `propose_edit`.",
      inputSchema: { owner_team: z.string().optional().describe("Only this team's pages") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => after(run(() => service.stale(args))),
  ));

  registered.set("propose_edit", server.registerTool(
    "propose_edit",
    writeText("propose_edit", {
      title: "Propose an edit (opens a PR)",
      description:
        "Propose a change to a page by opening a pull request against the knowledge repo for the owning team to review. Never writes to the default branch. Give one of: `edits` (exact old→new replacements, each `old` must match once), a new `body` (everything after the frontmatter, as `read` returns it; the frontmatter is kept), the full new `content`, frontmatter included, or `append` (a section added at the end of the page as it is now). `frontmatter` sets the page's title, type, status, review_every or description, alone or with `edits`, `body` or `append`; every other byte of the frontmatter is kept. id, owner_team, acl and last_verified cannot be changed here, and a page that isn't canonical can't be made canonical: only `verify`, by a member of its owning team, does that. To retire a page, set `frontmatter: { status: \"deprecated\" }`: a deprecated page is never cited, `search` lists it under `excluded`, and `stale` stops listing it. To rename or move the page, give `move_to`; to add images or PDFs, `attachments`; to add the change to an open PR you opened for this page, its `pr_number`.",
      inputSchema: {
        id: idArg,
        edits: z
          .array(z.object({ old: z.string().min(1), new: z.string() }))
          .optional()
          .describe("Exact replacements, applied in order"),
        body: z.string().optional().describe("Full replacement body: the page as `read` returns it in `content`, edited. The frontmatter is kept as it is"),
        content: z.string().optional().describe("Full replacement file content, frontmatter included"),
        append: z.string().optional().describe("Markdown added at the end of the page as it is on the default branch; the rest of the page is left as it is"),
        // Loose: a key outside the five reaches the service, which refuses it by name
        // (`acl` among them), rather than being dropped or refused with zod's own words.
        frontmatter: z
          .looseObject({
            title: z.string().optional(),
            type: z.enum(PAGE_TYPES).optional(),
            status: z.enum(STATUSES).optional(),
            review_every: z.string().optional().describe("A period like 30d, 12w, 6m or 1y"),
            description: z.string().nullable().optional().describe("One line; null removes it"),
          })
          .optional()
          .describe("Fields to set in the page's frontmatter, as it is on the default branch. Only these five; the rest of the frontmatter is kept byte for byte"),
        reason: z.string().min(1).describe("Why this change is needed; goes in the PR description"),
        draft: z.boolean().optional().describe("Open as a draft PR"),
        move_to: z
          .string()
          .optional()
          .describe("A new path for the page under the knowledge root, e.g. `runbooks/database/failover.md`. One PR moves its file and its attachments and rewrites the links to them in pages you can see; the page keeps its id. Alone or with a change to the text"),
        attachments: z
          .array(z.object({ name: z.string(), data: z.string() }))
          .optional()
          .describe("Images or PDFs committed in the page's `<stem>.assets/` directory in the same PR, each linked from the page as it will be: `name` (lowercase letters, digits, `-` and `_`, ending .png, .jpg, .jpeg, .gif, .webp or .pdf) and `data` (base64). At most 10, 5 MiB each and 10 MiB in all. No SVG; a JPEG or WebP carrying location metadata is refused"),
        pr_number: z
          .number()
          .int()
          .min(1)
          .max(1e9)
          .optional()
          .describe("Add this change as a new commit to an open PR you opened with propose_edit for this page (and nothing else), instead of opening another"),
        polish: z
          .boolean()
          .optional()
          .describe(
            "A polish: restructure and reword only. The server refuses it if the frontmatter, any code block, inline code, link, URL, number with its unit, or count of not/never/must/should/only changes",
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
        "For members of the page's owning team: confirm the page is still true, as it stands. For a canonical page it records the verification at once, with no PR, on the `docsworth/verifications` branch (never the default branch): who, today's date and the default branch's commit. The page's review date is renewed from then on, and `recorded` links the record. For a draft it opens a PR that makes it canonical and sets last_verified to today, so agents can cite it once that PR is merged; it looks first for a verify PR open on the page, and where it finds one it opens no other and names that one; a deprecated page is refused. Either way it moves each of the page's `sources` (the files it describes in other repositories) to the commit its repository's default branch is at now, and says whether each file changed since. Nothing else on the page changes. Use it once someone on the team has checked the page against what it describes. If anything in it is wrong, use `propose_edit` instead (it can't set last_verified), and verify once that's merged. Anyone else is refused: `read` and `stale` name the team to ask.",
      inputSchema: {
        id: idArg,
        version: z.string().regex(/^[0-9a-f]{40}$/).optional().describe("The page's version as you read it (`ui_page`'s `version`). Local mode needs it, and refuses another. On GitHub a draft's verify refuses a file that isn't it, the server's checkout when it isn't given"),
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
        "Create a new knowledge page as a draft pull request for its owning team to review. Never writes to the default branch. The page is `status: draft`, so it can't be cited until, once merged, a member of its owning team verifies it and that verify PR is merged, which makes it canonical. With `verified: true`, from a member of the owning team who has read the whole body as sent and said it's true, the page is opened `status: canonical` instead, in a PR titled `New page:` that says so: merging it makes the page citable at once. To put several pages for one team and audience in one PR, give each after the first the `pr_number` the first returned: the page is added to that PR, which must be your own open draft PR of pages with the same `owner_team`, `acl` and `verified` (at most 20 files in a PR). The server picks its id and file name from the title: its whole words, up to 40 characters, numbered `-2`, `-3` when a page or an open draft has the name, so lead the title with the words that name the page. CODEOWNERS must assign `owner_team` where it lands: the type's directory (runbooks/, services/, guides/, policies/) or `dir`, or, where CODEOWNERS routes that directory by file name (`runbooks/payments-*`), a name starting `<owner_team>-`, which the server tries when the plain name is another team's.",
      inputSchema: {
        type: z.enum(["runbook", "service", "guide", "policy"]).describe("The page type; ADRs are written by hand"),
        title: z.string().min(1).describe("One line"),
        owner_team: z.string().min(1).describe("The team slug that owns the page, e.g. `platform`"),
        acl: z.string().optional().describe("`internal` (the default) or a team you're on"),
        dir: z.string().optional().describe("Directory under the knowledge root, e.g. `runbooks` or `services/payments`"),
        description: z.string().optional().describe("One line, used in search"),
        body: z.string().min(1).describe("The page's markdown, after the frontmatter"),
        source_url: z.string().optional().describe("Where the content came from (an http or https URL)"),
        reason: z.string().min(1).describe("Why this page is needed; goes in the PR description"),
        draft: z.boolean().optional().describe("Open as a draft PR (the default). Not with `pr_number`"),
        verified: z
          .boolean()
          .optional()
          .describe("Only when the user is on `owner_team`, has read the whole body as you send it, and said it's true: the page opens canonical, so merging its PR makes it citable. Refused for anyone else, and in a folder with no GitHub repository"),
        pr_number: z.number().int().min(1).max(1e9).optional().describe("Add the page to this open draft PR of yours (the `pr_number` an earlier `draft_page` returned), whose pages have the same `owner_team`, `acl` and `verified`"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      ...writeMeta,
    }),
    (args) => after(run(() => service.draftPage(args))),
  ));

  registered.set("check_pr", server.registerTool(
    "check_pr",
    {
      title: "Check a Docsworth pull request",
      description:
        "Check a pull request that `propose_edit`, `verify` or `draft_page` opened: whether it's open, merged or closed, its reviews, and the page it touches. Use it to follow up on a proposal before acting on it: before `verify` after an edit, or before proposing the same change again. A PR without a Docsworth PR's shape (its branch, base and files), or one touching a page you can't see, is reported as not found, the same as a number with no PR. The shape isn't proof of who opened it: check the number your own write returned. An open verify PR is `outdated` when merging it now would make citable text its verifier didn't read (the page changed on the default branch since it opened, or the PR did): it should be closed, and the page verified again.",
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
      { title: "Capabilities", description: "For the Docsworth web app: who is served, in which mode, and whether writes would work.", inputSchema: {}, annotations: view },
      () => after(run(() => service.uiCapabilities({ proCommands: opts.proCommands }))),
    ));
    registered.set("ui_overview", server.registerTool(
      "ui_overview",
      {
        title: "Overview",
        description: "For the Docsworth web app: counts of the caller's visible pages, by team, with what is due soon, what is stale, what changed recently, and the drafts the caller's teams own.",
        inputSchema: {
          list_limit: z.number().int().min(1).max(1000).optional().describe("At most this many of each list: the most pressing first"),
          recent_all: z.boolean().optional().describe("Recently changed pages of every audience, not only internal ones"),
          drafts_all: z.boolean().optional().describe("The drafts the caller's teams own of every audience, not only internal ones"),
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
          status: z.enum(["canonical", "draft", "deprecated", "overdue", "due_soon"]).optional(),
          path: z.string().optional().describe("Only pages in this folder under the knowledge root, and below it"),
          sort: z.enum(["title", "changed", "due"]).optional(),
          limit: z.number().int().min(1).max(1000).optional(),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiPages(args))),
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
    registered.set("ui_history", server.registerTool(
      "ui_history",
      {
        title: "Page history",
        description: "For the Docsworth web app: the commits that changed a page's file (date, author and sha, no subject), or with `commit` that change's two sides, as the caller may see them.",
        inputSchema: {
          id: idArg,
          commit: z.string().optional().describe("A full commit sha from the page's list"),
          limit: z.number().int().min(1).max(100).optional(),
        },
        annotations: view,
      },
      (args) => after(run(() => service.uiHistory(args))),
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
    registered.set("ui_sources", server.registerTool(
      "ui_sources",
      {
        title: "Sources",
        description: "For the Docsworth web app: whether each file a page's `sources` names changed since its pin, read with the caller's own GitHub token.",
        inputSchema: { id: idArg },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      (args) => after(run(() => service.uiSources(args))),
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
        description: "For the Docsworth web app: a page as `read` shows it, with the ids of the visible pages it links to.",
        inputSchema: { id: idArg },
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
