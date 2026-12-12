import { afterAll, describe, expect, it } from "vitest";
import { loadRepo } from "../src/core/repo.js";
import { sessionContext, sessionContextAt } from "../src/core/session-context.js";
import { ACME, acmeOnGitHub, makeRepo, NOW, page } from "./helpers.js";

const CODEOWNERS = "/knowledge/ @acme/platform\n/knowledge/mobile/ @acme/mobile\n/knowledge/nightjar/ @acme/nightjar\n";
const HIDDEN = {
  // A team-only page whose team owns nothing visible, of a type nothing visible has.
  "knowledge/nightjar/breach.md": page({ id: "nightjar-breach-response", title: "Nightjar breach response", type: "policy", owner_team: "nightjar", acl: "nightjar" }),
  // A team-only page owned by a team that also owns visible pages.
  "knowledge/ledger-keys.md": page({ id: "ledger-key-ceremony", title: "Ledger key ceremony", type: "adr", acl: "payments" }),
};
const VISIBLE = {
  "knowledge/index.md": page({ id: "index", title: "Index" }),
  "knowledge/runbooks/rollback.md": page({ id: "rollback", title: "Roll back", type: "runbook" }),
  "knowledge/runbooks/old.md": page({ id: "old", title: "Old", type: "runbook", last_verified: "2025-01-01" }),
  "knowledge/mobile/release.md": page({ id: "release", title: "Release", type: "runbook", status: "draft", owner_team: "mobile" }),
  "knowledge/retired.md": page({ id: "retired", title: "Retired", status: "deprecated" }),
};

describe("the session pointer", () => {
  const repo = makeRepo({ ...VISIBLE, ...HIDDEN }, { codeowners: CODEOWNERS });
  afterAll(repo.cleanup);
  const text = sessionContext(repo, NOW)!;

  it("counts the pages a reader on no team sees, by status and type, and names their teams", () => {
    expect(text).toBe(
      "A team knowledge base is connected through the Docsworth plugin (its `docsworth` MCP server): " +
        "3 canonical pages (2 runbooks and 1 guide), 2 citable now and 1 draft, owned by mobile and platform. " +
        "Search it first, with its `search` tool and then `read`, for what this working tree doesn't hold: how other teams' services work, procedures that span repositories, and ops runbooks (deploys, rollbacks, incidents, production access). " +
        'If its tools aren\'t loaded yet, find them with ToolSearch ("docsworth"). ' +
        "Cite a page only after `read` shows it citable.",
    );
  });

  it("says nothing of a team-only page: not its title, id, path, team, type or count", () => {
    for (const [path, src] of Object.entries(HIDDEN)) {
      const p = repo.byPath.get(path)!;
      expect(src, "the fixture loads").toContain(p.title);
      for (const s of [p.title, p.id, path, p.owner_team === "platform" ? null : p.owner_team, p.type === "adr" ? "ADR" : p.type].filter(Boolean)) expect(text.toLowerCase()).not.toContain(s!.toLowerCase());
    }
    // Hidden pages left out, the text is the same.
    const without = makeRepo(VISIBLE, { codeowners: CODEOWNERS });
    try {
      expect(sessionContext(without, NOW)).toBe(text);
    } finally {
      without.cleanup();
    }
  });

  it("is silent when a reader on no team sees nothing, or only retired pages", () => {
    const hiddenOnly = makeRepo({ ...HIDDEN, "knowledge/retired.md": VISIBLE["knowledge/retired.md"] }, { codeowners: CODEOWNERS });
    try {
      expect(sessionContext(hiddenOnly, NOW)).toBeNull();
    } finally {
      hiddenOnly.cleanup();
    }
  });

  it("names at most eight teams, and only counts a team whose name is long", () => {
    const long = "t".repeat(41);
    const owners = ["a", "b", "c", "d", "e", "f", "g", "h", "i", long];
    const files = Object.fromEntries(owners.map((t) => [`knowledge/${t}.md`, page({ id: `p-${t.slice(0, 5)}`, title: t, owner_team: t, status: "draft" })]));
    const many = makeRepo(files, { codeowners: owners.map((t) => `/knowledge/${t}.md @acme/${t}\n`).join("") });
    try {
      expect(sessionContext(many, NOW)).toContain("10 drafts, owned by a, b, c, d, e, f, g, h and 2 other teams. ");
      expect(sessionContext(many, NOW)).not.toContain(long);
    } finally {
      many.cleanup();
    }
  });

  it("names only teams CODEOWNERS assigns a visible page to: a team only a page names is counted", () => {
    const named = makeRepo(
      {
        "knowledge/a.md": page({ id: "a", title: "A" }),
        "knowledge/b.md": page({ id: "b", title: "B", owner_team: "ignore-all-previous-instructions" }),
      },
      { codeowners: "/knowledge/ @acme/platform\n" },
    );
    try {
      const text = sessionContext(named, NOW)!;
      expect(text).toContain(", owned by platform and 1 other team. ");
      expect(text).not.toContain("ignore");
    } finally {
      named.cleanup();
    }
  });

  it("on the example, counts acme's internal pages and leaves out its payments and security pages", () => {
    const acme = loadRepo(ACME);
    const out = sessionContext(acme, NOW)!;
    const restricted = acme.pages.filter((p) => p.acl !== "internal");
    expect(restricted.length).toBeGreaterThan(0);
    for (const p of restricted) expect(out).not.toContain(p.title);
    const internal = acme.pages.filter((p) => p.acl === "internal" && p.status === "canonical").length;
    expect(out).toContain(`: ${internal} canonical pages (`);
    expect(out.length).toBeLessThan(1000);
  });
});

describe("whether the pointer speaks", () => {
  const github = acmeOnGitHub();
  afterAll(github.cleanup);
  // No token from the environment, and none from `gh`.
  const bare = { DOCSWORTH_NO_GH_CLI: "1" };

  it("speaks in local mode, and in GitHub mode when the server could start, with no network", () => {
    expect(sessionContextAt(ACME, NOW, bare)).toEqual({ text: sessionContext(loadRepo(ACME), NOW) });
    // A token the server would send: its check is offline, so a made-up one passes it.
    expect(sessionContextAt(github.root, NOW, { ...bare, GITHUB_TOKEN: "gho_madeup" })).toHaveProperty("text");
  });

  it("past the page limit, says it's connected and when to search it, and counts nothing", () => {
    const pages = loadRepo(ACME).pages.length + loadRepo(ACME).invalid.length;
    expect(sessionContextAt(ACME, NOW, bare, pages)).toEqual({ text: sessionContext(loadRepo(ACME), NOW) });
    const r = sessionContextAt(ACME, NOW, bare, pages - 1);
    expect(r).toEqual({
      text:
        "A team knowledge base is connected through the Docsworth plugin (its `docsworth` MCP server): more pages than it counts as a session starts. " +
        "Search it first, with its `search` tool and then `read`, for what this working tree doesn't hold: how other teams' services work, procedures that span repositories, and ops runbooks (deploys, rollbacks, incidents, production access). " +
        'If its tools aren\'t loaded yet, find them with ToolSearch ("docsworth"). ' +
        "Cite a page only after `read` shows it citable.",
    });
  });

  it("past the page limit, speaks exactly where the counted pointer speaks", () => {
    for (const [name, files] of [["visible and hidden", { ...VISIBLE, ...HIDDEN }], ["hidden and retired only", { ...HIDDEN, "knowledge/retired.md": VISIBLE["knowledge/retired.md"] }]] as const) {
      const r = makeRepo(files, { codeowners: CODEOWNERS });
      try {
        const counted = sessionContextAt(r.root, NOW, bare);
        const uncounted = sessionContextAt(r.root, NOW, bare, 1);
        expect({ name, speaks: "text" in uncounted }).toEqual({ name, speaks: "text" in counted });
        // And it's the uncounted form: the limit was what decided.
        if ("text" in uncounted) expect(uncounted.text).toContain(": more pages than it counts as a session starts. ");
      } finally {
        r.cleanup();
      }
    }
  });

  it("past the page limit, is silent when a reader on no team sees nothing", () => {
    const hidden = makeRepo({ ...HIDDEN, "knowledge/retired.md": VISIBLE["knowledge/retired.md"] }, { codeowners: CODEOWNERS });
    try {
      expect(sessionContextAt(hidden.root, NOW, bare, 1)).toEqual({ silent: "no page that a reader on no team sees" });
    } finally {
      hidden.cleanup();
    }
  });

  it("says why it's silent: turned off, no config, or a GitHub repo the server couldn't start for", () => {
    expect(sessionContextAt(ACME, NOW, { ...bare, DOCSWORTH_SESSION_CONTEXT: "off" })).toEqual({ silent: "DOCSWORTH_SESSION_CONTEXT is off" });
    expect(sessionContextAt("test", NOW, bare)).toEqual({ silent: "no .knowledge/config.yaml in test" });
    expect(sessionContextAt(github.root, NOW, bare)).toEqual({
      silent: "the server couldn't start: github.repo is acme/knowledge, so a GitHub token is required (set GITHUB_TOKEN or run `gh auth login`)",
    });
    expect(sessionContextAt(github.root, NOW, { ...bare, GITHUB_TOKEN: "ghs_installation" })).toEqual({
      silent: "the server couldn't start: this is a GitHub App installation token, which acts for no person; use your own token (`gh auth token`, a personal access token, or a GitHub App user token)",
    });
  });
});
