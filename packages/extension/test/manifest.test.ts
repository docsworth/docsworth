import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// R15: what the extension may do is exactly what the manifest grants. Each line here is a
// permission or exposure the plan decided on; a change to one is a change to this test.

const EXT = process.env.DOCSWORTH_EXTENSION_ROOT!;
const manifest = JSON.parse(readFileSync(join(EXT, "public/manifest.json"), "utf8"));

describe("the manifest", () => {
  it("asks for exactly the side panel, storage, the context menu, alarms, and the clicked tab", () => {
    expect(manifest.manifest_version).toBe(3);
    // alarms: a capture's time limit is kept even if nothing else happens (handoff.ts).
    // activeTab and scripting: capture.js runs in a tab only after a click there, the menu's
    // or the toolbar button's (capture.ts); no host access to any site comes with them.
    expect(manifest.permissions).toEqual(["sidePanel", "storage", "contextMenus", "alarms", "activeTab", "scripting"]);
    // 130: storage.session.getKeys(), so the worker lists the captures without reading the token.
    expect(manifest.minimum_chrome_version).toBe("130");
    expect(manifest.optional_permissions).toBeUndefined();
  });

  it("reaches the local server, and a team's https server only once the person allows it; runs in Gmail's top frame alone", () => {
    expect(manifest.host_permissions).toEqual(["http://127.0.0.1/*"]);
    // Team mode (R30): asked for one origin at a time, in Connect's click (team.ts), never granted
    // at install. Only https: a team server's token never goes over http.
    expect(manifest.optional_host_permissions).toEqual(["https://*/*"]);
    expect(manifest.content_scripts).toEqual([{ matches: ["https://mail.google.com/*"], js: ["gmail.js"], run_at: "document_idle", all_frames: false }]);
  });

  it("exposes nothing to other extensions, and only messaging to pages on 127.0.0.1", () => {
    expect(manifest.web_accessible_resources).toBeUndefined();
    // The web app at the server's origin hands over the browser's token when Connect asks
    // (from-browser.ts). No `ids`: no other extension can connect. No other host, not even
    // localhost: the extension's server is always 127.0.0.1.
    expect(manifest.externally_connectable).toEqual({ matches: ["http://127.0.0.1/*"] });
  });

  it("listens to pages only in the page that clicked Connect, never in the worker", () => {
    const worker = readFileSync(join(EXT, "src/background.ts"), "utf8") + readFileSync(join(EXT, "src/worker.ts"), "utf8");
    expect(worker).not.toContain("onMessageExternal");
    expect(worker).not.toContain("onConnectExternal");
  });

  it("lets its pages run only its own scripts, and connect only to the local server or over https", () => {
    const csp: string = manifest.content_security_policy.extension_pages;
    const directives = Object.fromEntries(csp.split(";").map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k!, v]));
    expect(directives["script-src"]).toEqual(["'self'"]);
    expect(directives["default-src"]).toEqual(["'self'"]);
    // A host permission doesn't lift the CSP: without https: here, every call to a team origin is
    // blocked. CORS and the host permission still decide which origins answer.
    expect(directives["connect-src"]).toEqual(["http://127.0.0.1:*", "https:"]);
    expect(directives["object-src"]).toEqual(["'none'"]);
    expect(csp).not.toMatch(/unsafe|https?:\/\/(?!127\.0\.0\.1|localhost)/);
    expect(csp).not.toMatch(/\bhttp:(?!\/\/127\.0\.0\.1)/);
  });

  it("opens the panel from the worker, so a toolbar click gives the extension the tab", () => {
    const worker = readFileSync(join(EXT, "src/background.ts"), "utf8");
    expect(worker).toContain("chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false })");
    expect(worker).toContain("chrome.action.onClicked.addListener((tab) => onAction(chrome, tab))");
  });

  it("pins storage.session to trusted contexts in the worker, rather than lean on Chrome's default", () => {
    const worker = readFileSync(join(EXT, "src/background.ts"), "utf8");
    expect(worker).toContain('chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })');
  });
});
