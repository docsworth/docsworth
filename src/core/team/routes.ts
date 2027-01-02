import type { IncomingMessage, ServerResponse } from "node:http";
import { userInfo } from "node:os";
import type { StepBy, StepSubject, TeamStep } from "../audit-log.js";
import { type AccessRules, checkClaimOrigin, corsHeaders } from "../serve/auth.js";
import { HttpError, readJson } from "../serve/pair-routes.js";
import type { TeamConfig } from "../service/registry.js";
import { GUEST_DAYS, GUEST_DAYS_MAX, GUEST_NAME, guestLabel, guestName } from "../guest.js";
import { type ClientKind, nameFor, type PeopleStore, type Person, type Who } from "./people.js";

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

/** `POST /admin/invite`'s answer for a guest: `renewed`, where they were one already. */
export interface GuestInvited {
  link: string;
  guest: string;
  expires: string;
  /** When their access ends, and since when they've been a guest. */
  until: string;
  since: string;
  renewed?: true;
  /** The repos they can read, by this server's names for them. */
  repos: string[];
}

/** One guest in `GET /admin/people`. */
export interface GuestListing {
  name: string;
  /** What they can read now, by this server's names; and where the admin let them in, as GitHub names it. */
  repos: { name: string; access: RepoAccess }[];
  let_into: string[];
  since: string;
  by: string;
  until: string;
  ended?: true;
  tokens: PersonListing["tokens"];
  invite: string | null;
}

/** A self-invite (Settings' "connect another browser or the extension") works this long. */
export const SELF_INVITE_MS = 10 * 60_000;
const HOUR = 3_600_000;

/** A repository this server serves, and whether it takes guests, by the config it's served by now; null while it hasn't started, when neither can be told. */
export type GuestRepo = { name: string; repo: string; takes: boolean } | { name: string; repo: null; takes: null };

export interface TeamContext {
  config: TeamConfig;
  people: PeopleStore;
  rules: () => AccessRules;
  /** The names of the repos the server serves. */
  repoNames: () => readonly string[];
  /** A person's access to a repo, as GitHub gives it, or for a guest the admin and the repository; null for none. */
  access: (who: Who, repo: string) => Promise<RepoAccess | null>;
  /** Every repo this server serves, and whether it takes guests. */
  guestRepos: () => Promise<GuestRepo[]>;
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

/** Who a token is for, without which. */
const whoOf = (p: Who): Who => (p.guest ? { guest: p.guest } : { userId: p.userId, login: p.login });
/** What a person's own client is told of who they are. */
const saidOf = (p: Who) => (p.guest ? { login: null, guest: p.guest.name } : { login: p.login });

const link = (ctx: TeamContext, code: string) => `${ctx.config.origin}/#i=${code}`;
/** Token ids for the server's log: public, as `service people` lists them. */
const tokenList = (ids: readonly string[]) => `${ids.length} token${ids.length === 1 ? "" : "s"} (${ids.join(", ")})`;

/** Printable, one line, at most 80 characters: a client's label, which the admin reads. */
const cleanLabel = (v: unknown) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim().slice(0, 80) : "");

/** Each repo the person can access, with that access. */
export async function reposFor(ctx: TeamContext, who: Who): Promise<{ name: string; access: RepoAccess }[]> {
  const out: { name: string; access: RepoAccess }[] = [];
  for (const name of ctx.repoNames()) {
    // One repo GitHub doesn't answer for is left out, not the whole answer.
    const access = await ctx.access(who, name).catch((err: unknown) => (ctx.log?.(`couldn't check ${nameFor(who)}'s access to ${name}: ${(err as Error).message}`), null));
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
      ctx.log?.(`${nameFor(r.person)} connected ${client === "web" ? "a browser" : "an extension"} (token ${r.person.tokenId})`);
      return send(200, { token: r.token, ...saidOf(r.person) });
    }
    if (r.code === "browser_only") return send(409, error("browser_only", "this invite is for a guest, who reads in a browser: open the link there. It hasn't been used"));
    if (r.code === "limited") return send(429, error("limited", "too many invite links that didn't work; try again in a minute"), { "retry-after": "60" });
    if (r.code === "again") {
      ctx.log?.("an invite link was used again: reopening it from the browser's history does that, but if its person isn't connected, someone else took it: revoke them and invite them again");
      await ctx.step("claimed_again", whoOf(r), "server").catch((err: unknown) => ctx.log?.(`couldn't record a reused invite: ${(err as Error).message}`));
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
    if (pathname === "/me") {
      const until = person.guest && ctx.people.letInNow(person.guest.id)?.until;
      return send(200, { ...saidOf(person), ...(until ? { until } : {}), repos: await reposFor(ctx, person) });
    }
    if (pathname === "/me/invite") {
      try {
        await ctx.step("self_invited", person, "person");
      } catch (err) {
        ctx.log?.(`couldn't record a self-invite, so none was made: ${(err as Error).message}`);
        return send(503, error("unavailable", "the audit log couldn't record the invite, so none was made; try again"));
      }
      const made = ctx.people.invite({ ...whoOf(person), ttlMs: SELF_INVITE_MS, issuedBy: person.guest ? guestLabel(person.guest.name) : person.login, parent: person.tokenId });
      if (!made) {
        ctx.log?.(`${nameFor(person)}'s token ${person.tokenId} was revoked while its self-invite waited on the audit log, so none was made`);
        return send(401, error("unauthorized", "this token was revoked while the invite was being made, so none was made"));
      }
      return send(200, { link: link(ctx, made.code), expires: made.expires });
    }
    if (pathname === "/me/revoke") {
      const revoked = ctx.people.revokeToken(person.tokenId);
      await ctx.closeTokens(revoked);
      ctx.log?.(`${nameFor(person)} disconnected: ${tokenList(revoked)} revoked; their sessions are closed`);
      await ctx.step("revoked", person, "person").catch((err: unknown) => ctx.log?.(`couldn't record a revoke: ${(err as Error).message}`));
      return send(200, { revoked });
    }
    return send(404, error("not_found", "no such route"));
  });
}

/** Who is listed, for `service people`: each person, their repos, tokens and outstanding invite. */
async function people(ctx: TeamContext): Promise<{ people: PersonListing[]; guests?: GuestListing[] }> {
  const guests = ctx.people.guests();
  const all = ctx.people.list();
  const tokens = all.tokens.flatMap((t) => (t.guest ? [] : [t]));
  const invites = all.invites.flatMap((i) => (i.guest ? [] : [i]));
  const people = await onGitHub(ctx, tokens, invites);
  if (!guests.length) return { people };
  const listed = guests.map(async (g): Promise<GuestListing> => {
    const mine = (e: Who) => e.guest?.id === g.id;
    return {
      name: g.name,
      repos: await reposFor(ctx, { guest: { id: g.id, name: g.name } }),
      let_into: g.repos,
      since: g.since,
      by: g.by,
      until: g.until,
      ...(ctx.people.ended(g) ? { ended: true as const } : {}),
      tokens: all.tokens.filter(mine).map(({ guest: _, userId: __, login: ___, ...t }) => t),
      invite: all.invites.find(mine)?.expires ?? null,
    };
  });
  return { people, guests: await Promise.all(listed) };
}

type Of<K extends "tokens" | "invites"> = Extract<ReturnType<PeopleStore["list"]>[K][number], { guest?: undefined }>[];

async function onGitHub(ctx: TeamContext, tokens: Of<"tokens">, invites: Of<"invites">): Promise<PersonListing[]> {
  const ids = [...new Set([...tokens.map((t) => t.userId), ...invites.map((i) => i.userId)])];
  return Promise.all(
    ids.map(async (userId) => {
      const login = tokens.find((t) => t.userId === userId)?.login ?? invites.find((i) => i.userId === userId)!.login;
      return {
        userId,
        login,
        repos: await reposFor(ctx, { userId, login }),
        tokens: tokens.filter((t) => t.userId === userId).map(({ userId: _, login: __, guest: ___, ...t }) => t),
        invite: invites.find((i) => i.userId === userId)?.expires ?? null,
      };
    }),
  );
}

/** A guest's invite names them and the repos they're let into. */
const ADMIN_BODY = 8 * 1024;

/**
 * `POST /admin/invite { guest, repos?, days?, hours? }`: lets in someone with no GitHub account, or renews them. Only into
 * repos that take guests, which their own config says: where none is named, the only one that does.
 */
async function inviteGuest(ctx: TeamContext, body: Record<string, unknown>, send: ReturnType<typeof sender>): Promise<void> {
  const hours = body.hours === undefined ? ctx.config.inviteHours : body.hours;
  if (typeof hours !== "number" || !(hours > 0 && hours <= 168)) return send(400, error("invalid", "an invite works for more than 0 and at most 168 hours"));
  const days = body.days === undefined ? GUEST_DAYS : body.days;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > GUEST_DAYS_MAX) return send(400, error("invalid", `a guest is let in for a whole number of days, 1 to ${GUEST_DAYS_MAX}`));
  const name = typeof body.guest === "string" ? guestName(body.guest) : "";
  if (!GUEST_NAME.test(name)) return send(400, error("invalid", "a guest's name is 1 to 60 letters, digits, spaces and `. , ' -`, and starts with a letter or a digit"));
  const names = body.repos === undefined ? [] : body.repos;
  if (!Array.isArray(names) || !names.every((n): n is string => typeof n === "string")) return send(400, error("invalid", "`repos` is a list of repositories' names"));

  const all = await ctx.guestRepos();
  const takes = all.filter((r): r is Extract<GuestRepo, { repo: string }> => r.takes === true);
  const down = all.filter((r) => r.takes === null);
  const list = (rs: readonly { name: string }[]) => rs.map((r) => r.name).join(", ");
  if (!takes.length && !down.length)
    return send(403, error("no_guests", "no repository here takes guests: set `guests: internal` under `policy` in its .knowledge/config.yaml, through a pull request, then update this server's checkout"));
  for (const n of names) {
    const there = all.find((r) => r.name === n);
    if (!there) return send(404, error("unknown_repo", `no repository here is named ${/^[a-z0-9-]{1,40}$/.test(n) ? n : "that"}${takes.length ? `; those that take guests: ${list(takes)}` : ""}`));
    if (there.takes === null) return send(503, error("unavailable", `${n} hasn't started, so whether it takes guests can't be told: see \`docsworth service status\`, then try again`));
    if (!there.takes) return send(403, error("no_guests", `${n} doesn't take guests: set \`guests: internal\` under \`policy\` in its .knowledge/config.yaml, through a pull request, then update this server's checkout`));
  }
  // A renewal replaces the repositories they may read, so one that's down now would be dropped without a word.
  if (!names.length && down.length)
    return send(400, error("choose_repo", `${list(down)} ${down.length > 1 ? "haven't" : "hasn't"} started, so whether guests may read ${down.length > 1 ? "them" : "it"} can't be told: name the repositories this guest may read${takes.length ? ` (${list(takes)} ${takes.length > 1 ? "take" : "takes"} guests)` : ""}`));
  if (!names.length && takes.length > 1) return send(400, error("choose_repo", `several repositories here take guests (${list(takes)}): name those this guest may read`));
  const into = names.length ? takes.filter((r) => names.includes(r.name)) : takes;

  const there = ctx.people.guestNamed(name);
  const guest = { id: there?.id ?? ctx.people.newGuestId(), name: there?.name ?? name };
  try {
    await ctx.step("invited", { guest }, "admin");
  } catch (err) {
    return send(503, error("unavailable", `the audit log couldn't record the invite, so none was made: ${(err as Error).message}`));
  }
  const made = ctx.people.letIn({ ...guest, renews: there !== null, repos: into.map((r) => r.repo), days, ttlMs: hours * HOUR, issuedBy: userInfo().username });
  if (!made) return send(503, error("unavailable", "a guest of that name was let in or revoked meanwhile; look at who is let in, then try again"));
  for (const tokenId of made.ended) await ctx.step("expired", { guest, tokenId }, "server").catch((err: unknown) => ctx.log?.(`couldn't record an expired token: ${(err as Error).message}`));
  ctx.log?.(`${there ? "renewed" : "let in"} ${guestLabel(made.guest.name)}, to read ${list(into)} until ${made.guest.until.slice(0, 10)}`);
  const answer: GuestInvited = { link: link(ctx, made.code), guest: made.guest.name, expires: made.expires, until: made.guest.until, since: made.guest.since, ...(there ? { renewed: true as const } : {}), repos: into.map((r) => r.name) };
  return send(200, answer);
}

/** `POST /admin/revoke { guest }`: ends a guest's access and forgets them. By name, which no login is taken for. */
async function revokeGuest(ctx: TeamContext, body: Record<string, unknown>, send: ReturnType<typeof sender>): Promise<void> {
  const guest = typeof body.guest === "string" ? ctx.people.guestNamed(body.guest) : null;
  if (!guest) return send(404, error("not_found", "no guest here has that name"));
  const revoked = ctx.people.revokeGuest(guest.id);
  await ctx.closeTokens(revoked);
  ctx.log?.(`revoked ${guestLabel(guest.name)}: ${revoked.length ? tokenList(revoked) : "no token"} and any invite outstanding; their sessions are closed`);
  await ctx.step("revoked", { guest: { id: guest.id, name: guest.name } }, "admin").catch((err: unknown) => ctx.log?.(`couldn't record a revoke: ${(err as Error).message}`));
  return send(200, { revoked });
}

/** The admin's routes, with the server token (checked by the server, as is the Host). */
export async function handleAdmin(req: IncomingMessage, res: ServerResponse, pathname: string, ctx: TeamContext, repos: () => Promise<object>): Promise<void> {
  const send = sender(res, ctx);
  const want = pathname === "/admin/people" || pathname === "/admin/repos" ? "GET" : "POST";
  if (req.method !== want) return send(405, error("method_not_allowed", `use ${want}`), { allow: want });
  return guarded(send, ctx, pathname, async () => {
    if (pathname === "/admin/repos") {
      req.resume();
      return send(200, await repos());
    }
    if (pathname === "/admin/people") {
      req.resume();
      return send(200, await people(ctx));
    }
    const body = await readJson(req, ctx.maxBodyBytes ?? ADMIN_BODY, ctx.bodyTimeoutMs ?? 5000);
    if (pathname === "/admin/invite" && body.guest !== undefined) return inviteGuest(ctx, body, send);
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
      if (body.guest !== undefined) return revokeGuest(ctx, body, send);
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
          ? `revoked ${nameFor(owner)}'s token ${target}: ${tokenList(revoked)}; their sessions are closed`
          : revoked.length
            ? `revoked ${nameFor(subject!)}: ${tokenList(revoked)} and any invite outstanding; their sessions are closed`
            : `revoked ${nameFor(subject!)}'s outstanding invite; no client of theirs was connected`,
      );
      await ctx.step("revoked", subject!, "admin").catch((err: unknown) => ctx.log?.(`couldn't record a revoke: ${(err as Error).message}`));
      return send(200, { revoked });
    }
    return send(404, error("not_found", "no such route"));
  });
}
