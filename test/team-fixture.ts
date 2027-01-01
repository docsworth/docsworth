import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Identity } from "../src/core/acl.js";
import { ManagedRepo, type Stoppable } from "../src/core/serve/repo-host.js";
import { startServer, type TeamServer } from "../src/core/serve/server.js";
import { SessionTable } from "../src/core/serve/sessions.js";
import type { TeamConfig } from "../src/core/service/registry.js";
import { GuestIdentity } from "../src/core/team/identity.js";
import { PeopleStore } from "../src/core/team/people.js";
import type { RepoAccess } from "../src/core/team/routes.js";
import { copyAcme, fixedIdentity, NOW } from "./helpers.js";
import { testCertificate, tlsFront } from "./tls-front.js";

// A team-mode server for the clients' tests (the web app's and the extension's): the real
// startServer in team mode, serving two copies of examples/acme ("alpha" and "beta") to people
// with their own tokens, behind a TLS front at its https team origin, as people reach one in
// production. GitHub's answers (who a login is, and each person's access) are the fixture's: alice
// writes alpha, bob reads both, carol reads neither. Each person reads as a member of platform.

export const TEAM_USERS: Record<string, number> = { alice: 101, bob: 202, carol: 303 };
const ACCESS: Record<number, Record<string, RepoAccess>> = { 101: { alpha: "write" }, 202: { alpha: "read", beta: "read" } };
const SERVER_WHO: Identity = { mode: "github", login: "docsbot", teams: new Set(), repoAccess: true, canWrite: true };
const personWho = (login: string): Identity => ({ mode: "github", login, teams: new Set(["platform"]), repoAccess: true, canWrite: false });

export interface TeamFixture {
  /** The team origin: https://127.0.0.1:<the front's port>. */
  origin: string;
  /** The front's certificate (self-signed), for a client to trust. */
  cert: string;
  people: PeopleStore;
  /** An invite link for one of TEAM_USERS, as `service invite` prints it. */
  invite(login: string): string;
  /** The same for a guest: someone with no GitHub account, let into alpha, which takes guests, and not beta. */
  inviteGuest(name: string): string;
  /** The tokens the server holds now: never a secret. */
  tokens(): { id: string; login: string | undefined; client: string; label: string }[];
  close(): Promise<void>;
}

/** Starts the server and its front; `extensions` are ids allowed besides the Docsworth extension's, `webRoot` a built web app to serve. */
export async function teamFixture(opts: { extensions?: ReadonlySet<string>; webRoot?: string } = {}): Promise<TeamFixture> {
  const keys = testCertificate();
  let serverPort = 0;
  const front = await tlsFront(keys, () => serverPort);
  const origin = `https://127.0.0.1:${front.port}`;
  const config: TeamConfig = { origin, host: `127.0.0.1:${front.port}`, tokenIdleDays: 90, inviteHours: 24 };
  const state = mkdtempSync(join(tmpdir(), "docsworth-team-fixture-"));
  const people = new PeopleStore(state, { idleDays: 90 });
  const copies = ["alpha", "beta"].map(() => copyAcme());
  const config0 = join(copies[0]!.root, ".knowledge/config.yaml");
  writeFileSync(config0, `${readFileSync(config0, "utf8").trimEnd()}\npolicy:\n  guests: internal\n`);
  const guestIn = (name: string, guest: { id: string; name: string }) =>
    new GuestIdentity({ guest, gh: () => null as never, repo: `acme/${name}`, find: (id) => people.letInNow(id), takesGuests: () => name === "alpha" });
  const hosts = ["alpha", "beta"].map(
    (name, i) =>
      new ManagedRepo(name, {
        start: async (): Promise<Stoppable> => {
          const sessions = new SessionTable({
            root: copies[i]!.root,
            identity: fixedIdentity(SERVER_WHO),
            who: SERVER_WHO,
            audit: null,
            includeQueries: false,
            now: () => NOW,
            log: () => {},
            personIdentity: (person) => person.guest ? { get: () => guestIn(name, person.guest!).get(), fresh: () => guestIn(name, person.guest!).get(), github: null } : fixedIdentity({ ...personWho(person.login), userId: person.userId }),
          });
          return { sessions, who: SERVER_WHO, audit: null, stop: () => sessions.close() };
        },
      }),
  );
  const team: TeamServer = {
    config,
    people,
    access: async (who, repo) => (who.guest ? guestIn(repo, who.guest).access() : (ACCESS[who.userId]?.[repo] ?? null)),
    guestRepos: async () => ["alpha", "beta"].map((name) => ({ name, repo: `acme/${name}`, takes: name === "alpha" })),
    user: async (login) => (TEAM_USERS[login] ? { id: TEAM_USERS[login]!, login } : null),
    step: async () => {},
  };
  const s = await startServer({ repos: hosts, port: 0, token: "s".repeat(43), extensions: opts.extensions ?? new Set(), webRoot: opts.webRoot ?? null, log: () => {}, team });
  serverPort = s.port;
  return {
    origin,
    cert: keys.cert,
    people,
    invite: (login) => `${origin}/#i=${people.invite({ userId: TEAM_USERS[login]!, login, ttlMs: 3_600_000, issuedBy: "admin" }).code}`,
    inviteGuest: (name) => `${origin}/#i=${people.letIn({ id: people.guestNamed(name)?.id ?? people.newGuestId(), renews: people.guestNamed(name) !== null, name, repos: ["acme/alpha"], days: 90, ttlMs: 3_600_000, issuedBy: "admin" })!.code}`,
    tokens: () => people.list().tokens.map((t) => ({ id: t.id, login: t.login, client: t.client, label: t.label })),
    async close() {
      await Promise.all([s.close(), front.close()]);
      for (const c of copies) c.cleanup();
      rmSync(state, { recursive: true, force: true });
    },
  };
}
