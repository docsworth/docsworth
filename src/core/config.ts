import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { z } from "zod";
import { UserError } from "./errors.js";
import { type Collection, type FieldDef, FIELD_TYPES, MAX_COLLECTIONS, MAX_FIELDS, MAX_OPTIONS, nameProblem, optionProblem, sortable } from "./page-fields.js";
import { ID_RE } from "./schema.js";
import { insecureUrl } from "./url.js";

export const CONFIG_PATH = ".knowledge/config.yaml";

/** The MCP tools a policy can name (kept here so config doesn't import the server). */
export const POLICY_TOOLS = ["search", "read", "list", "stale", "propose_edit", "verify", "draft_page", "comment"] as const;
const TeamSlug = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, "a lowercase team slug like `platform`");

const MirrorSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("confluence"),
    name: z.string().default("confluence"),
    base_url: z.string().url().superRefine((u, ctx) => {
      const why = insecureUrl(u);
      if (why) ctx.addIssue({ code: "custom", message: `base_url ${why}` });
    }),
    spaces: z.array(z.object({ key: z.string().min(1), acl: z.string().default("internal") })).min(1),
  }),
  z.object({
    kind: z.literal("notion"),
    name: z.string().default("notion"),
    root_page_ids: z.array(z.string()).default([]),
    acl: z.string().default("internal"),
  }),
]);

/**
 * A directory in the repo, in one spelling: `knowledge/`, `./knowledge` and `knowledge//` are
 * `knowledge`, since paths join to it and a trailing slash would double. It's named relative to
 * the repo, which redaction and CODEOWNERS paths are built on: the repo itself (`.`, or `/`,
 * which a join makes the same), a directory above it, an absolute path and a Windows separator
 * are refused. So are git's own directory (a ref named `x.md` is a file adopt would write) and
 * Docsworth's state.
 */
function repoDir(what: string) {
  return z
    .string()
    .transform((s) => posix.normalize(s).replace(/(.)\/+$/, "$1"))
    .refine(
      (s) => s !== "." && s !== ".." && !s.startsWith("../") && !s.startsWith("/") && !/^[A-Za-z]:/.test(s) && !s.includes("\\"),
      `${what} is a directory in the repo, named relative to it: not the repo itself (.), not above it (..), not absolute; such as \`knowledge\``,
    )
    .refine(
      (s) => !s.split("/").some((seg) => seg.toLowerCase() === ".git") && !/^\.knowledge(\/|$)/i.test(s),
      `${what} can't be in git's own directory (.git) or Docsworth's (.knowledge)`,
    );
}

const FieldSchema = z
  .object({
    type: z.enum(FIELD_TYPES),
    options: z
      .array(z.string())
      .min(1)
      .max(MAX_OPTIONS, `at most ${MAX_OPTIONS} options`)
      .optional(),
  })
  .strict()
  .superRefine(({ type, options }, ctx) => {
    if ((type === "select") !== (options !== undefined)) ctx.addIssue({ code: "custom", path: ["options"], message: type === "select" ? "a `select` field needs its `options`" : `only a \`select\` field has \`options\`, not a \`${type}\`` });
    options?.forEach((o, i) => {
      const why = optionProblem(o);
      if (why) ctx.addIssue({ code: "custom", path: ["options", i], message: why });
      if (options.indexOf(o) !== i) ctx.addIssue({ code: "custom", path: ["options", i], message: `\`${o}\` is listed twice` });
    });
  });

/** A folder whose pages have fields (page-fields.ts), as `Collection` has it. */
const CollectionSchema = z
  .object({
    folder: z.string().refine((f) => !/[\\\u0000-\u001f]/.test(f) && f.split("/").every((seg) => seg !== "" && !seg.startsWith(".")), "a folder under the knowledge root, by its path from there, such as `incidents` or `ops/incidents`"),
    fields: z.record(z.string(), FieldSchema),
    sort: z.string().optional(),
    group: z.string().optional(),
  })
  .strict()
  .superRefine(({ fields, sort, group }, ctx) => {
    const names = Object.keys(fields);
    if (!names.length || names.length > MAX_FIELDS) ctx.addIssue({ code: "custom", path: ["fields"], message: `a collection has 1 to ${MAX_FIELDS} fields` });
    for (const name of names) {
      const why = nameProblem(name);
      if (why) ctx.addIssue({ code: "custom", path: ["fields", name], message: why });
    }
    if (sort !== undefined && !sortable({ fields: names.map((name) => ({ name, type: "text" })) }, sort.replace(/^-/, "")))
      ctx.addIssue({ code: "custom", path: ["sort"], message: `\`${sort}\` is neither a field here nor \`title\`, \`owner_team\` or \`last_verified\`` });
    if (group !== undefined && !(Object.hasOwn(fields, group) && fields[group]!.type === "select")) ctx.addIssue({ code: "custom", path: ["group"], message: `\`${group}\` isn't a \`select\` field here` });
  })
  .transform(({ fields, ...rest }): Collection => ({ ...rest, fields: Object.entries(fields).map(([name, def]): FieldDef => ({ name, ...def })) }));

export const ConfigSchema = z.object({
  format: z.literal(1).default(1),
  knowledge_root: repoDir("the knowledge root").default("knowledge"),
  /**
   * Directories a docs site serves at its root (Docusaurus's `static/`): lint reads a
   * root-relative attachment link (`/img/x.png`) from them too.
   */
  static_dirs: z.array(repoDir("a static directory")).default([]),
  /**
   * Where the team's docs site serves the pages, as `https://docs.example.com/docs/`.
   * Redaction reads a link to a URL under it as the route it names.
   */
  site_url: z
    .string()
    .url()
    .superRefine((u, ctx) => {
      // `.url()` has reported a value that isn't one; this runs all the same.
      const at = URL.canParse(u) ? new URL(u) : undefined;
      if (!at) return;
      if (at.protocol !== "https:" && at.protocol !== "http:") ctx.addIssue({ code: "custom", message: "site_url must be an http or https URL" });
      else if (at.username || at.password || at.search || at.hash) ctx.addIssue({ code: "custom", message: "site_url is an origin and a path, with no credentials, query or fragment" });
    })
    .optional(),
  github: z.object({
    /** Team owners resolve to @<org>/<team>. Required even for local-only repos. */
    org: z.string().min(1).transform((s) => s.toLowerCase()),
    /** owner/name. When set, GitHub is the ACL authority and a token is required. */
    repo: z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/, "owner/name")
      .optional(),
    default_branch: z.string().optional(),
    /** REST API base for GitHub Enterprise Server, e.g. https://ghe.example.com/api/v3. */
    api_url: z
      .string()
      .url()
      .superRefine((u, ctx) => {
        const why = insecureUrl(u);
        if (why) ctx.addIssue({ code: "custom", message: `github.api_url ${why}` });
      })
      .optional(),
  }),
  sla: z.object({ due_soon_days: z.number().int().min(0).default(14) }).default({ due_soon_days: 14 }),
  /** Append page-id-only read events to .knowledge/usage.jsonl (feeds the digest). */
  usage_log: z.boolean().default(false),
  /**
   * Pages the plugin's session pointer names by id, in this order (`sessionContext`), of those a
   * reader on no team sees and can cite. The repository picks them, not a page's author: a page's
   * own text never reaches that instruction position, but this file is the repository's, as
   * CODEOWNERS is (and `policy.admins` must own it, where set).
   */
  session_pages: z
    .array(z.string().regex(ID_RE, "lowercase letters, digits and dashes").max(64, "at most 64 characters"))
    .max(50, "at most 50 pages")
    .superRefine((ids, ctx) => {
      ids.forEach((id, i) => {
        if (ids.indexOf(id) !== i) ctx.addIssue({ code: "custom", path: [i], message: `\`${id}\` is listed twice` });
      });
    })
    .default([]),
  /** The attributed audit log (src/core/audit-log.ts). Off unless enabled. */
  audit_log: z
    .object({
      enabled: z.boolean().default(false),
      /** Default: a state directory outside the checkout. Inside it, git must ignore it. */
      dir: z.string().min(1).optional(),
      /** Record search query text. Off: queries can carry sensitive text. */
      include_queries: z.boolean().default(false),
      /** Fail a tool call (closed) when its event can't be written. */
      required: z.boolean().default(false),
      retention_days: z.number().int().min(1).default(365),
    })
    .strict() // `requred: true` must fail, not quietly make the log optional
    // "Required" with nothing enabled would quietly mean no audit log at all.
    .refine((a) => !a.required || a.enabled, { message: "audit_log.required needs audit_log.enabled: true (otherwise nothing is audited)" })
    .default({ enabled: false, include_queries: false, required: false, retention_days: 365 }),
  skills: z.object({ out_dir: z.string().default("skills") }).default({ out_dir: "skills" }),
  /** Keys a site generator keeps in frontmatter (Docusaurus's `sidebar_position`, say): lint doesn't warn on them. */
  frontmatter: z
    .object({ extra_fields: z.array(z.string().min(1)).default([]) })
    // `extra_field:` must fail, not quietly leave every key warned on.
    .strict()
    .default({ extra_fields: [] }),
  /** Folders whose pages have fields, each shown as a table or a board. */
  collections: z
    .array(CollectionSchema)
    .max(MAX_COLLECTIONS, `at most ${MAX_COLLECTIONS} collections`)
    .superRefine((all, ctx) => {
      all.forEach(({ folder }, i) => {
        if (all.findIndex((c) => c.folder === folder) !== i) ctx.addIssue({ code: "custom", path: [i, "folder"], message: `\`${folder}\` is listed twice` });
      });
    })
    .default([]),
  mirror: z
    .object({
      out_dir: z.string().default(".knowledge/mirror"),
      sources: z.array(MirrorSourceSchema).default([]),
      /** Serve mirrored pages to agents as non-citable context (v0.2 L2). Off by default. */
      serve: z.boolean().default(false),
    })
    .default({ out_dir: ".knowledge/mirror", sources: [], serve: false }),
  /** Org policy and roles (src/core/policy.ts). Every default keeps v0.1 behaviour. */
  policy: z
    .object({
      /** The team that must own .knowledge/config.yaml and CODEOWNERS in CODEOWNERS (lint). */
      admins: TeamSlug.optional(),
      /** Per-tool allowlists. An empty list disables the tool for everyone. */
      tools: z.partialRecord(z.enum(POLICY_TOOLS), z.object({ teams: z.array(TeamSlug) }).strict()).default({}),
      /** `disabled`: propose_edit and verify are not offered at all. */
      writes: z.enum(["enabled", "disabled"]).default("enabled"),
      /** Mark write tools so Claude Code asks a human on every call (defence in depth). */
      require_human_approval: z.boolean().default(false),
      /** `denied`: search and read never return a gated page's text, even with include_stale. */
      include_stale: z.enum(["allowed", "denied"]).default("allowed"),
      /** How long team membership is cached for reads: the deprovisioning window. */
      identity_cache_seconds: z.number().int().min(30).max(3600).default(300),
      /** While GitHub can't be reached: `internal` answers internal pages, read-only, to someone it has confirmed on this machine; `refuse`, nothing. */
      github_unreachable: z.enum(["refuse", "internal"]).default("refuse"),
      /** On a team server, people its admin lets in by name, with no GitHub account (team/people.ts): `internal` lets them read internal pages and comment; `none`, nothing. */
      guests: z.enum(["none", "internal"]).default("none"),
    })
    // A typo here must be an error, not a silently ignored key: `write: disabled`
    // would otherwise leave writes on.
    .strict()
    .default({ tools: {}, writes: "enabled", require_human_approval: false, include_stale: "allowed", identity_cache_seconds: 300, github_unreachable: "refuse", guests: "none" }),
  digest: z
    .object({
      /** Env var holding the shared Slack incoming-webhook URL. */
      slack_webhook_env: z.string().default("SLACK_WEBHOOK_URL"),
      /**
       * Per-team webhook env vars. Each MUST point at that team's own private channel:
       * restricted page titles are posted there by name. Shared channels go through
       * slack_webhook_env, where restricted pages are only counted.
       */
      team_webhooks: z.record(z.string(), z.string()).default({}),
      /**
       * A second team, told in the digest of the other teams' pages with a flag nobody has answered for `after_days`:
       * past the review date, a source changed, a problem reported. Off unless named. A week at least, so that the
       * owners' own digest has told them first; and GitHub's record of who changed what since goes back a year.
       */
      backup: z
        .object({ team: TeamSlug, after_days: z.number().int().min(7).max(180) })
        .strict()
        .optional(),
    })
    .default({ slack_webhook_env: "SLACK_WEBHOOK_URL", team_webhooks: {} }),
  /** Pro: the audit collector. Docsworth pro parses it; core only reserves the key. */
  audit_http: z.unknown().optional(),
})
  // Every top-level key is known, so a misspelled block (`polciy:`, `audit_lgo:`) is an
  // error rather than a silently dropped one that would leave writes on or auditing off.
  .strict();

export type Config = z.infer<typeof ConfigSchema>;
export type MirrorSourceConfig = z.infer<typeof MirrorSourceSchema>;

export class ConfigError extends UserError {}

/** The folders of the repository that hold pages, its own and a wiki's mirrored ones: each has readers of its own, so none may be a page's source (`outsidePages`). */
export const pageFolders = (config: Config): string[] => [config.knowledge_root, config.mirror.out_dir];

export function loadConfig(repoRoot: string): Config {
  const abs = join(repoRoot, CONFIG_PATH);
  if (!existsSync(abs)) throw new ConfigError(`no ${CONFIG_PATH} in ${repoRoot} (run \`docsworth init\`)`);
  return parseConfig(readFileSync(abs, "utf8"));
}

/** A config file's text, read as `loadConfig` reads it (a git blob of an older one, say). */
export function parseConfig(text: string): Config {
  let raw: unknown;
  try {
    raw = parseYaml(text, { schema: "core" }) as unknown;
    // Its collections by their texts, as a page's values are read (`writtenFields`): the option `1.0` is that, and not the number 1.
    if (raw && typeof raw === "object" && (raw as { collections?: unknown }).collections) raw = { ...raw, collections: (parseYaml(text, { schema: "failsafe", logLevel: "error" }) as { collections: unknown }).collections };
  } catch (err) {
    // Said as any invalid config is, with where it goes wrong: the first line of the parser's
    // message, which names the line and column (the rest quotes the file).
    if (err instanceof YAMLParseError) throw new ConfigError(`invalid ${CONFIG_PATH}: isn't valid YAML: ${err.message.split("\n")[0]!.replace(/:$/, "")}`);
    throw err;
  }
  const result = ConfigSchema.safeParse(raw ?? {});
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new ConfigError(`invalid ${CONFIG_PATH}: ${detail}`);
  }
  return result.data;
}
