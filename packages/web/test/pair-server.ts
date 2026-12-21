// Not a test: a server repos.test.tsx forks, with an IPC channel, so a test can answer its
// pairing dialog. The real startServer over a copy of examples/acme; only the dialog (osascript)
// is the test's: each script shown is sent to the test, and when the test says so, Allow is
// clicked. A separate process, since an in-process server inside
// happy-dom would get happy-dom's Request and Response.

import type { DialogResult } from "../../../src/core/serve/dialog.js";
import { LOCAL_IDENTITY } from "../../../src/core/identity.js";
import { startServer } from "../../../src/core/serve/server.js";
import { copyAcme, fixedIdentity, NOW } from "../../../test/helpers.js";

const acme = copyAcme();
let answer: ((r: DialogResult) => void) | null = null;
const ask = (script: string) => {
  process.send!({ dialog: script });
  return { done: new Promise<DialogResult>((r) => (answer = r)), kill() {} };
};
process.on("message", (m: { allow?: boolean }) => {
  if (m.allow) answer?.({ exitCode: 0, stdout: "Allow\nfalse\n", stderr: "" });
});

const s = await startServer({
  root: acme.root,
  identity: fixedIdentity(LOCAL_IDENTITY),
  who: LOCAL_IDENTITY,
  audit: null,
  includeQueries: false,
  now: () => NOW,
  port: 0,
  token: process.env.PAIR_TOKEN!,
  extensions: new Set(),
  webRoot: null,
  pairing: { ask, label: "acme" },
});
process.send!({ port: s.port });
process.on("disconnect", () => {
  void s.close().then(() => {
    acme.cleanup();
    process.exit(0);
  });
});
