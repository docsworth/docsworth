import { X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { teamFixture, type TeamFixture } from "../../../test/team-fixture.js";
import { type Command, ROOT, runCase } from "./fixtures.js";

// The app on a team's server, behind an HTTPS front as in production. There's no Node and no CLI in
// the app here: a team needs neither (R3).

const open: { fixture: TeamFixture; home: string }[] = [];
afterEach(async () => {
  for (const { fixture, home } of open.splice(0)) {
    await fixture.close().catch(() => undefined);
    rmSync(home, { recursive: true, force: true });
  }
});

describe("a team's server", () => {
  it.for([
    ["is joined by an invite link alone, used on the person's click", "join"],
    ["is removed by its own Disconnect, its data deleted", "remove-team"],
    ["isn't removed when a window's unsaved edits are to stay", "remove-stay"],
    ["keeps its data while the server can't take the revoke", "remove-untold"],
    ["can be removed anyway when it can't be reached", "team-unreachable"],
    ["isn't opened when its certificate isn't trusted", "team-untrusted"],
  ] as const)("%s", { timeout: 170_000 }, async ([, name], { signal }) => {
    const fixture = await teamFixture({ webRoot: join(ROOT, "dist/web") });
    const home = mkdtempSync(join(tmpdir(), "docsworth-desktop-team-"));
    open.push({ fixture, home });
    const revoke = fixture.people.revokeToken.bind(fixture.people);
    const commands: Record<string, Command> = {
      invite: (login) => fixture.invite(login),
      tokens: () => fixture.tokens(),
      stop: () => fixture.close(),
      "revoke-fails": (yes) => {
        fixture.people.revokeToken = yes === "yes" ? () => { throw new Error("the disk is full"); } : revoke;
      },
    };
    const env = { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: tmpdir(), DOCSWORTH_SERVICE_NAME: "docsworth-desktop-none", E2E_CERT: new X509Certificate(fixture.cert).raw.toString("base64") };
    const ran = await runCase(name, env, commands, { node: "/nonexistent/node", signal });
    expect(ran.out).toContain(`ok ${name}`);
    expect(ran.code).toBe(0);
  });
});
