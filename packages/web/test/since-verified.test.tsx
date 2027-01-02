import type { ChangedSinceVerified, FileSince } from "@docsworth/ui";
import { describe, expect, it } from "vitest";
import { clientWith, container, open, type Over, servingAcme, waitFor, waitForButton } from "./comment-app.js";

// Where the web app says what changed of the files a page names since it was verified: beside Verify where that's
// asked for, else once Verify is pressed, on a real `docsworth serve`. What git says is given in its place.

servingAcme();

const DUE = "rb-scale-cluster";
const changed: FileSince = { path: "scripts/scale.sh", change: "changed", commits: 2, day: "2026-10-10", commit: "a".repeat(40) };
const went: FileSince = { ...changed, path: "scripts/old.sh", change: "removed", commits: 1 };
const SAID: ChangedSinceVerified = { since: "2026-08-01", named: 3, files: [changed, went], busy: [], together: 0 };
const since = () => container.querySelector<HTMLElement>(".dw-since");
/** The files the rail lists as gone. */
const gone = () => [...container.querySelectorAll('.dw-rail [aria-label="Files it names that are gone"] code')].map((c) => c.textContent);
/** Presses Verify once the app knows that the person may. */
async function pressVerify() {
  const verify = await waitForButton("Verify (still true)", () => container);
  await waitFor(() => expect(verify.disabled).toBe(false));
  verify.click();
}
/** The page as the server gives it, with `over`. */
const pageWith = (over: () => Record<string, unknown>): Over => {
  const { client } = clientWith();
  return { ui_page: async (args) => ({ ...(await client.call<Record<string, unknown>>("ui_page", args)), ...over() }) };
};

describe("what changed since a page was verified", () => {
  it.each([
    ["", "2026-11-02"],
    [", on the day it was verified before too", "2026-08-01"],
  ])("is beside Verify on a page due for review, each file told once, until it's verified%s", async (_when, today) => {
    let verified = "2026-08-01";
    const c = clientWith({
      ...pageWith(() => ({ can_verify: true, sla_state: "overdue", last_verified: verified })),
      ui_since_verified: () => SAID,
      ui_gone: () => ({ checked: true, files: [went.path, "other.sh"].map((path) => ({ path, removed: "2026-10-10", commit: "aaaaaaa" })), undated: false }),
      verify: () => ((verified = today), { applied: true, id: DUE, path: "knowledge/x.md", status: "canonical" }),
    });
    await open(c.client, `/p/${DUE}`, "Verify (still true)");
    await waitFor(() => expect(since()?.textContent).toMatch(/^2 of the 3 files it names changed since it was verified on 2026-08-01: scripts\/scale\.sh: 2 commits, the last on 2026-10-10.*scripts\/old\.sh: removed on 2026-10-10/));
    expect(since()!.closest(".dw-status-action")).toBeTruthy();
    await waitFor(() => expect(gone()).toEqual(["other.sh"])); // the rail's, without the one said there
    expect([c.of("ui_since_verified"), c.of("ui_gone")]).toEqual([[{ id: DUE }], [{ id: DUE }]]);

    await pressVerify();
    (await waitForButton("Verify it", () => container)).click();
    await waitFor(() => expect(container.querySelector(".dw-status-action")!.textContent).toMatch(/^Verified: /));
    await waitFor(() => expect(since()).toBeNull());
    await waitFor(() => expect(gone()).toEqual([went.path, "other.sh"]));
    // Asked once: it was in sight already, so pressing Verify didn't say it again.
    expect(c.of("ui_since_verified")).toEqual([{ id: DUE }]);
  });

  it("is asked for with Verify, on a page that isn't due", async () => {
    const c = clientWith({ ...pageWith(() => ({ can_verify: true, sla_state: "fresh" })), ui_since_verified: () => SAID });
    await open(c.client, `/p/${DUE}`, "Verify (still true)");
    await waitFor(() => expect(c.of("ui_gone")).toHaveLength(1));
    expect([since(), c.of("ui_since_verified")]).toEqual([null, []]);
    await pressVerify();
    await waitFor(() => expect(since()?.nextElementSibling?.className).toContain("dw-confirm"));
    expect(since()!.closest(".dw-more-panel")).toBeTruthy();
  });
});
