// Not a test: the team-mode server team.test.tsx forks (test/team-fixture.ts, behind its HTTPS
// front), with an IPC channel, so a test can invite and revoke people and see which tokens the server holds.
// A separate process, since an in-process server inside happy-dom would get happy-dom's Request
// and Response.

import { TEAM_USERS, teamFixture } from "../../../test/team-fixture.js";

const team = await teamFixture();

process.on("message", (m: { invite?: string; guest?: string; tokens?: boolean; revoke?: string }) => {
  if (m.invite) process.send!({ link: team.invite(m.invite) });
  if (m.guest) process.send!({ link: team.inviteGuest(m.guest) });
  if (m.tokens) process.send!({ tokens: team.tokens() });
  // As `service revoke <login>` does to the store: their tokens stop working from the next request.
  if (m.revoke) process.send!({ revoked: team.people.revokePerson(TEAM_USERS[m.revoke]!) });
});
process.send!({ origin: team.origin, cert: team.cert });
process.on("disconnect", () => {
  void team.close().then(() => process.exit(0));
});
