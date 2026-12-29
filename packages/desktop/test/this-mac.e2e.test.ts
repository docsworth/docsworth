import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SHORTCUTS } from "../../ui/src/shortcuts.js";
import { runCase, Service } from "./fixtures.js";

// The app's windows on this Mac's login service: each case has a service, a home folder and a port
// of its own, so they run at the same time.

const services: Service[] = [];
const service = (port: number) => {
  const s = new Service(port);
  services.push(s);
  return s;
};
afterEach(async ({ task }) => void (await services.find((s) => s.port === (task.meta as { port?: number }).port)?.remove()), 60_000);

const CASES: [string, string, number, ((s: Service) => unknown)?][] = [
  ["opens the running service without a question, connected, in under 3 s", "opens-this-mac", 4931],
  ["connects five windows opened at once", "five-windows", 4932],
  ["stays disconnected after Disconnect, until the person connects it", "disconnect-stays", 4933],
  ["cuts a page off when the service moves to another port, and forgets the old one's token", "moves-port", 4934],
  ["cuts a page off when the service's process ends, and lets it back", "service-ends", 4935],
  ["sends another program on the port nothing but a request for proof", "impostor", 4936],
  ["sends a call the service never answered to nothing else", "calls-waiting", 4949],
  ["loads a page again when the service ends while it loads", "ends-while-loading", 4948],
  ["gets a page another sign-in code when the service ends while it signs in", "ends-while-signing-in", 4954],
  ["keeps what was typed when the service ends, whatever was loading or being asked", "edits-outlast", 4952],
  ["stays disconnected at a new port when disconnected on a page that was cut off", "disconnect-cut-off", 4953],
  ["starts a stopped service of another docsworth's, shows its web app and adds to it, its unit unchanged", "unit-untouched", 4937, (s) => (s.useAnother(), cpSync(s.folder, join(s.home, "second"), { recursive: true }))],
  ["restarts its own service once after an update, whose code the service then runs", "new-version", 4955],
  ["leaves another docsworth's service running after an update", "new-version", 4956, (s) => s.useAnother()],
  ["offers to replace an older docsworth's service, and does on a click, keeping what's typed", "older-service", 4959, (s) => s.useAnother("0.8.0")],
  ["says an older docsworth's service is why it's at Connect, and signs in by itself once that's replaced", "older-silent", 4964, (s) => (s.useAnother("0.8.0"), s.saysNothingOfItsState())],
  ["puts an older docsworth's service back when its own can't serve a folder that one did", "older-put-back", 4960, (s) => (s.useAnother("0.8.0"), s.onlyItsOwnLoads())],
  ["opens links elsewhere in the browser, and nothing but a link", "links", 4941],
  ["asks about unsaved edits before a window closes, a page reloads or the app quits", "unsaved", 4942],
  ["has a session for each tab, and leaves a restricted page's title in no file", "tabs-and-titles", 4943],
  ["has menus that take no key of the web app's", "menus", 4944],
  ["has a browser's dialogs, downloads, clipboard and printing", "browser-things", 4945],
  ["loads a page again once when its process crashes", "page-crash", 4946],
  ["saves an edit with diagrams and an attachment, and marks a comment on its words", "web-engine", 4947],
  ["says a team server on this Mac connects people by invite", "team-server-here", 4938],
];

describe.concurrent("this Mac's service", () => {
  it.for(CASES)(
    "%s",
    { timeout: 290_000 },
    async ([, name, port, prepare], { task, signal }) => {
      (task.meta as { port?: number }).port = port;
      const s = service(port);
      prepare?.(s);
      if (name === "team-server-here") writeFileSync(join(s.home, "config/docsworth/service.yaml"), `port: ${port}\nrepos:\n  - name: acme\n    path: ${s.folder}\nteam:\n  origin: https://docs.example.com\n`);
      await (name === "team-server-here" ? s.cli("install", "--no-open") : s.install());
      const ran = await runCase(name, { ...s.env, E2E_PORT2: String(port + 40), E2E_SHORTCUTS: JSON.stringify(SHORTCUTS) }, s.commands(), { signal });
      expect(ran.out).toContain(`ok ${name}`);
      expect(ran.code).toBe(0);
    },
  );

  it.for([
    ["never lets a program after the port have it, while macOS holds it", "held", 4950],
    ["stops the page from calling within 100 ms of a program taking the port, with a unit from before macOS held it", "old", 4951],
  ] as const)("%s", { timeout: 290_000 }, async ([, unit, port], { task, signal }) => {
    (task.meta as { port?: number }).port = port;
    const s = service(port);
    await s.install();
    const ran = await runCase("port-race", { ...s.env, E2E_UNIT: unit }, s.commands(), { signal, opened: true });
    expect(ran.out).toContain("ok port-race");
  });

  it("asks the first question with no service, sets a folder up on a yes, and removes its own service", { timeout: 170_000 }, async ({ task, signal }) => {
    (task.meta as { port?: number }).port = 4939;
    const s = service(4939);
    for (const dir of ["Documents/notes", "empty"]) mkdirSync(join(s.home, dir), { recursive: true });
    writeFileSync(join(s.home, "config/docsworth/service.yaml"), `port: ${s.port}\nrepos: []\n`);
    const ran = await runCase("folders", s.env, s.commands(), { signal });
    expect(ran.out).toContain("ok folders");
    expect(ran.code).toBe(0);
  });
});
