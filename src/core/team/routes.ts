import type { IncomingMessage, ServerResponse } from "node:http";
import { userInfo } from "node:os";
import type { StepBy, StepSubject, TeamStep } from "../audit-log.js";
import { type AccessRules, checkClaimOrigin, corsHeaders } from "../serve/auth.js";
import { HttpError, readJson } from "../serve/pair-routes.js";
import type { TeamConfig } from "../service/registry.js";
import type { ClientKind, PeopleStore, Person } from "./people.js";

// Team mode's routes, beside a repo's MCP: claiming an invite (no token), a person's own
// (`/me`, with their token), and the admin's (`/admin/…`, with the server token, which the
// server checks before these run). A person's access to each repo is GitHub's answer, asked
// through `access`; one with none isn't told the repo exists.

export type RepoAccess = "read" | "write";
export type { StepBy, StepSubject, TeamStep };

/** `POST /admin/invite`'s answer: the link, whom it's for, until when, and what they can reach. */
export interface Invited {
  link: string;
  login: string;
  expires: string;
  repos: { name: string; access: RepoAccess }[];
}

/** One person in `GET /admin/people`: never a secret, a hash or a code. */
export interface PersonListing {
  userId: number;
  login: string;
  repos: { name: string; access: RepoAccess }[];
  tokens: { id: string; client: ClientKind; label: string; created: string; invitedBy: string; parent: string | null; lastUsed: string }[];
  /** When their outstanding invite expires, if they have one. */
  invite: string | null;
}

/** A self-invite (Settings' "connect another browser or the extension") works this long. */
export const SELF_INVITE_MS = 10 * 60_000;
const HOUR = 3_600_000;

export interface TeamContext {
  config: TeamConfig;
  people: PeopleStore;
  rules: () => AccessRules;
  /** The names of the repos the server serves. */
  repoNames: () => readonly string[];
  /** A person's access to a repo, as GitHub gives it; null for none. */
  access: (who: { userId: number; login: string }, repo: string) => Promise<RepoAccess | null>;
  /** GitHub's user for a login, by id and current login; null for no such user, or an organization. */
  user: (login: string) => Promise<{ id: number; login: string } | null>;
  /** Closes the MCP sessions of revoked tokens. */
  closeTokens: (ids: readonly string[]) => Promise<void>;
  /** Records a step of a token's life, and who took it. `invited`, `self_invited` and `claimed` fail closed when it rejects. */
  step: (step: TeamStep, who: StepSubject, by: StepBy) => Promise<void>;
  securityHeaders: Readonly<Record<string, string>>;
  log?: (msg: string) => void;
  maxBodyBytes?: number;
  bodyTimeoutMs?: number;
}

const error = (code: string, message: string) => ({ error: { code, message } });
const NOT_FOUND = error("not_found", "this invite was already used, or has expired: ask for a new one");

function sender(res: ServerResponse, ctx: TeamContext, cors: Record<string, string> = {}) {
  return (status: number, body: unknown, extra: Record<string, string> = {}) => {
    res.writeHead(status, { ...ctx.securityHeaders, ...cors, "cache-control": "no-store", "content-type": "application/json", ...extra });
    res.end(JSON.stringify(body));
  };
}

const link = (ctx: TeamContext, code: string) => `${ctx.config.origin}/#i=${code}`;
/** Token ids for the server's log: public, as `service people` lists them. */
const tokenList = (ids: readonly string[]) => `${ids.length} token${ids.length === 1 ? "" : "s"} (${ids.join(", ")})`;

/** Printable, one line, at most 80 characters: a client's label, which the admin reads. */
const cleanLabel = (v: unknown) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim().slice(0, 80) : "");

/** Each repo the person can access, with that access. */
export async function reposFor(ctx: TeamContext, who: { userId: number; login: string }): Promise<{ name: string; access: RepoAccess }[]> {
  const out: { name: string; access: RepoAccess }[] = [];
  for (const name of ctx.repoNames()) {
    // One repo GitHub doesn't answer for is left out, not the whole answer.
    const access = await ctx.access(who, name).catch((err: unknown) => (ctx.log?.(`couldn't check @${who.login}'s access to ${name}: ${(err as Error).message}`), null));
    if (access) out.push({ name, access });
  }
  return out;
}

/** Runs a route, answering an HttpError (a body too big or too slow) with its status. */
async function guarded(send: ReturnType<typeof sender>, ctx: TeamContext, what: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (err instanceof HttpError) return send(err.status, error(err.code, err.message), { connection: "close" });
    ctx.log?.(`${what} failed: ${(err as Error).message}`);
    send(500, error("internal", "internal error"));
  }
}

/** POST /invite/claim `{ code, client, label }`: a personal token, once, for the invite's person. */
export async function handleClaim(req: IncomingMessage, res: ServerResponse, ctx: TeamContext): Promise<void> {
  const verdict = checkClaimOrigin(req, ctx.rules());
  const send = sender(res, ctx, verdict.ok && verdict.cors ? corsHeaders(verdict.cors) : {});
  if (!verdict.ok) return send(verdict.status, error("forbidden", verdict.message), { connection: "close" });
  if (req.method === "OPTIONS") {
    res.writeHead(204, { ...ctx.securityHeaders, ...(verdict.cors ? corsHeaders(verdict.cors) : {}), "cache-control": "no-store" }).end();
    return;
  }
  if (req.method !== "POST") return send(405, error("method_not_allowed", "use POST"), { allow: "POST, OPTIONS", connection: "close" });
  return guarded(send, ctx, "an invite claim", async () => {
    const body = await readJson(req, ctx.maxBodyBytes ?? 1024, ctx.bodyTimeoutMs ?? 5000);
    const client = body.client;
    if (client !== "web" && client !== "extension") return send(400, error("invalid", "`client` must be web or extension"));
    const code = typeof body.code === "string" ? body.code : "";
    const r = ctx.people.claim(code, client as ClientKind, cleanLabel(body.label));
    if (r.ok) {
      try {
        await ctx.step("claimed", r.person, "person");
      } catch (err) {
        // Fails closed: a token whose claim isn't on the record doesn't stand.
        ctx.people.revokeToken(r.person.tokenId);
        ctx.log?.(`couldn't record an invite's claim, so it was undone: ${(err as Error).message}`);
        return send(503, error("unavailable", "the claim couldn't be recorded; ask for a new invite"));
      }
      ctx.log?.(`@${r.person.login} connected ${client === "web" ? "a browser" : "an extension"} (token ${r.person.tokenId})`);
      return send(200, { token: r.token, login: r.person.login });
    }
    if (r.code === "limited") return send(429, error("limited", "too many invite links that didn't work; try again in a minute"), { "retry-after": "60" });
    if (r.code === "again") {
      ctx.log?.("an invite link was used again: reopening it from the browser's history does that, but if its person isn't connected, someone else took it: revoke them and invite them again");
      await ctx.step("claimed_again", { userId: r.userId, login: r.login }, "server").catch((err: unknown) => ctx.log?.(`couldn't record a reused invite: ${(err as Error).message}`));
    }
    return send(404, NOT_FOUND);
  });
}

/** GET /me, POST /me/invite, POST /me/revoke: a person's own, with their token. */
export async function handleMe(req: IncomingMessage, res: ServerResponse, pathname: string, ctx: TeamContext, person: Person): Promise<void> {
  const send = sender(res, ctx);
  const want = pathname === "/me" ? "GET" : "POST";
  if (req.method !== want) return send(405, error("method_not_allowed", `use ${want}`), { allow: want });
  return guarded(send, ctx, pathname, async () => {
    req.resume(); // a body, if any, is nobody's
    if (pathname === "/me") return send(200, { login: person.login, repos: await reposFor(ctx, person) });
    if (pathname === "/me/invite") {
      try {
        await ctx.step("self_invited", person, "person");
      } catch (err) {
        ctx.log?.(`couldn't record a self-invite, so none was made: ${(err as Error).message}`);
        return send(503, error("unavailable", "the audit log couldn't record the invite, so none was made; try again"));
      }
      const made = ctx.people.invite({ userId: person.userId, login: person.login, ttlMs: SELF_INVITE_MS, issuedBy: person.login, parent: person.tokenId });
      if (!made) {
        ctx.log?.(`@${person.login}'s token ${person.tokenId} was revoked while its self-invite waited on the audit log, so none was made`);
        return send(401, error("unauthorized", "this token was revoked while the invite was being made, so none was made"));
      }
      return send(200, { link: link(ctx, made.code), expires: made.expires });
    }
    if (pathname === "/me/revoke") {
      const revoked = ctx.people.revokeToken(person.tokenId);
      await ctx.closeTokens(revoked);
      ctx.log?.(`@${person.login} disconnected: ${tokenList(revoked)} revoked; their sessions are closed`);
      await ctx.step("revoked", person, "person").catch((err: unknown) => ctx.log?.(`couldn't record a revoke: ${(err as Error).message}`));
      return send(200, { revoked });
    }
    return send(404, error("not_found", "no such route"));
  });
}

/** Who is listed, for `service people`: each person, their repos, tokens and outstanding invite. */
async function people(ctx: TeamContext): Promise<PersonListing[]> {
  const { tokens, invites } = ctx.people.list();
  const ids = [...new Set([...tokens.map((t) => t.userId), ...invites.map((i) => i.userId)])];
  return Promise.all(
    ids.map(async (userId) => {
      const login = tokens.find((t) => t.userId === userId)?.login ?? invites.find((i) => i.userId === userId)!.login;
      return {
        userId,
        login,
        repos: await reposFor(ctx, { userId, login }),
        tokens: tokens.filter((t) => t.userId === userId).map(({ userId: _, login: __, ...t }) => t),
        invite: invites.find((i) => i.userId === userId)?.expires ?? null,
      };
    }),
  );
}

/** The admin's routes, with the server token (checked by the server, as is the Host). */
export async function handleAdmin(req: IncomingMessage, res: ServerResponse, pathname: string, ctx: TeamContext, repos: () => Promise<unknown>): Promise<void> {
  const send = sender(res, ctx);
  const want = pathname === "/admin/people" || pathname === "/admin/repos" ? "GET" : "POST";
  if (req.method !== want) return send(405, error("method_not_allowed", `use ${want}`), { allow: want });
  return guarded(send, ctx, pathname, async () => {
    if (pathname === "/admin/repos") {
      req.resume();
      return send(200, { repos: await repos() });
    }
    if (pathname === "/admin/people") {
      req.resume();
      return send(200, { people: await people(ctx) });
    }
    const body = await readJson(req, ctx.maxBodyBytes ?? 1024, ctx.bodyTimeoutMs ?? 5000);
    if (pathname === "/admin/invite") {
      const login = typeof body.login === "string" ? body.login : "";
      const hours = body.hours === undefined ? ctx.config.inviteHours : body.hours;
      if (typeof hours !== "number" || !(hours > 0 && hours <= 168)) return send(400, error("invalid", "an invite works for more than 0 and at most 168 hours"));
      const user = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(login) ? await ctx.user(login) : null;
      if (!user) return send(404, error("no_such_user", `GitHub has no user named ${/^[A-Za-z0-9_-]{1,100}$/.test(login) ? login : "that"}`));
      const repos = await reposFor(ctx, { userId: user.id, login: user.login });
      if (!repos.length) return send(403, error("no_access", `GitHub gives @${user.login} no access to any repository this server serves: give them read access to one first`));
      const issuedBy = userInfo().username;
      try {
        await ctx.step("invited", { userId: user.id, login: user.login }, "admin");
      } catch (err) {
        return send(503, error("unavailable", `the audit log couldn't record the invite, so none was made: ${(err as Error).message}`));
      }
      const { code, expires } = ctx.people.invite({ userId: user.id, login: user.login, ttlMs: hours * HOUR, issuedBy });
      return send(200, { link: link(ctx, code), login: user.login, expires, repos });
    }
    if (pathname === "/admin/revoke") {
      const target = typeof body.target === "string" ? body.target : "";
      const owner = ctx.people.ownerOf(target);
      let revoked = owner ? ctx.people.revokeToken(target) : [];
      let subject: StepSubject | null = owner ? { ...owner, tokenId: target } : null;
      if (!owner) {
        const userId = ctx.people.userIdOf(target);
        if (userId === null) return send(404, error("not_found", "no token, and no person with a token or an invite, is named that"));
        subject = { userId, login: target };
        revoked = ctx.people.revokePerson(userId);
      }
      await ctx.closeTokens(revoked);
      // As the CLI says it: the admin running the server sees each revoke in its log too.
      ctx.log?.(
        owner
          ? `revoked @${owner.login}'s token ${target}: ${tokenList(revoked)}; their sessions are closed`
          : revoked.length
            ? `revoked @${subject!.login}: ${tokenList(revoked)} and any invite outstanding; their sessions are closed`
            : `revoked @${subject!.login}'s outstanding invite; no client of theirs was connected`,
      );
      await ctx.step("revoked", subject!, "admin").catch((err: unknown) => ctx.log?.(`couldn't record a revoke: ${(err as Error).message}`));
      return send(200, { revoked });
    }
    return send(404, error("not_found", "no such route"));
  });
}
