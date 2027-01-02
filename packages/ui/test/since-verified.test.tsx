import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocsworthClient } from "../src/client.js";
import { SinceVerified } from "../src/components/since-verified.js";
import type { ChangedSinceVerified, FileSince } from "../src/types.js";

// What's said beside Verify of the files a page names: which changed since it was verified, and never that
// none did where that couldn't be told, nor a file twice.

let root: HTMLElement | undefined;
afterEach(() => {
  if (root) render(null, root), root.remove();
  root = undefined;
});
/** What the page is told of the files listed that aren't there. */
const told: ReadonlySet<string>[] = [];
const SAID = { since: "2026-10-01", named: 3, files: [], busy: [], together: 0 };
const file = (path: string, over: Partial<FileSince> = {}): FileSince => ({ path, change: "changed", commits: 1, day: "2026-10-10", commit: "abcdef0123".padEnd(40, "0"), ...over });

function draw(answer: ChangedSinceVerified | Error) {
  root = document.createElement("div");
  document.body.appendChild(root);
  const client = { call: vi.fn(async () => (answer instanceof Error ? Promise.reject(answer) : answer)) };
  render(<SinceVerified client={client as unknown as DocsworthClient} id="a" onTold={(paths) => told.push(paths)} />, root);
  return client.call;
}
const words = () => root!.textContent!.trim().replace(/\s+/g, " ");
const says = async (answer: ChangedSinceVerified | Error) => {
  if (root) render(null, root), root.remove();
  const call = draw(answer);
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("ui_since_verified", { id: "a" }));
  await new Promise((r) => setTimeout(r, 20));
  return words();
};

describe("beside Verify", () => {
  it("says which of the files a page names changed, how often and when", async () => {
    expect(await says({ ...SAID, files: [file("a.sh")] })).toBe("1 of the 3 files it names changed since it was verified on 2026-10-01: a.sh: 1 commit, on 2026-10-10 (abcdef0)");
    expect(root!.querySelector("ul")).toBeNull();
    expect(await says({ ...SAID, named: 2, files: [file("a.sh"), file("b.sh")] })).toMatch(/^All 2 files it names changed since it was verified on 2026-10-01: a\.sh: /);
    expect(await says({ ...SAID, named: 1, files: [file("a.sh", { commits: 2 })] })).toBe("The file it names changed since it was verified on 2026-10-01: a.sh: 2 commits, the last on 2026-10-10 (abcdef0)");
    await says({ ...SAID, files: [file("a.sh", { url: "https://github.com/acme/shop/commit/abc" }), file("b.sh", { change: "moved", to: "ops/b.sh" }), file("d.sh", { change: "removed" })], named: 4 });
    expect([...root!.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["a.sh: 1 commit, on 2026-10-10", "b.sh: moved to ops/b.sh on 2026-10-10 (abcdef0)", "d.sh: removed on 2026-10-10 (abcdef0)"]);
    expect([...root!.querySelectorAll("a")].map((a) => [a.href, a.target, a.rel])).toEqual([["https://github.com/acme/shop/commit/abc", "_blank", "noopener noreferrer"]]);
  });

  it("says of one that moved that its text changed too, and not only that it's elsewhere", async () => {
    const went = file("b.sh", { change: "moved", to: "ops/b.sh", edited: true });
    expect(await says({ ...SAID, named: 1, files: [went] })).toMatch(/: b\.sh: moved to ops\/b\.sh on 2026-10-10 \(abcdef0\), and its text changed$/);
    await says({ ...SAID, named: 1, files: [{ ...went, url: "https://github.com/acme/shop/commits/abc/ops/b.sh" }] });
    expect(root!.querySelector("a")!.textContent).toBe("moved to ops/b.sh on 2026-10-10, and its text changed");
  });

  it("says that none did, and that this isn't the whole page", async () => {
    expect(await says(SAID)).toBe("None of the 3 files it names changed since it was verified on 2026-10-01. Check the rest of what it says.");
    expect(await says({ ...SAID, named: 1 })).toBe("The file it names hasn't changed since it was verified on 2026-10-01. Check the rest of what it says.");
  });

  it("says how many changed only along with the page, and never that they all did where one did", async () => {
    expect(await says({ ...SAID, together: 1 })).toBe("1 of the 3 files it names changed since it was verified on 2026-10-01, only along with the page itself. Check the rest of what it says.");
    expect(await says({ ...SAID, together: 3 })).toBe("All 3 files it names changed since it was verified on 2026-10-01, only along with the page itself. Check the rest of what it says.");
    expect(await says({ ...SAID, named: 1, together: 1 })).toBe("The file it names changed since it was verified on 2026-10-01, only along with the page itself. Check the rest of what it says.");
    expect(await says({ ...SAID, files: [file("a.sh")], together: 1 })).toBe("1 of the 3 files it names changed since it was verified on 2026-10-01: a.sh: 1 commit, on 2026-10-10 (abcdef0)1 more changed only along with the page itself.");
  });

  it("never says that none did where that couldn't be told, or asked", async () => {
    expect(await says({ ...SAID, why: "the history here starts after that day" })).toBe("Couldn't tell whether the files it names changed since it was verified on 2026-10-01: the history here starts after that day.");
    expect(await says({ ...SAID, files: [file("a.sh")], why: "the history here starts after that day" })).toMatch(/^1 of the 3 files .*Others may have changed too: the history here starts after that day\.$/);
    expect(await says(new Error("no"))).toBe("Couldn't check whether the files it names changed.");
  });

  it("never says that none changed without saying that files in other repositories weren't looked at", async () => {
    const there = "Its files in other repositories are under Files it describes.";
    expect(await says({ ...SAID, elsewhere: 2 })).toBe(`None of the 3 files it names changed since it was verified on 2026-10-01. Check the rest of what it says. ${there}`);
    expect(await says({ ...SAID, named: 1, elsewhere: 1 })).toBe("The file it names hasn't changed since it was verified on 2026-10-01. Check the rest of what it says. Its file in another repository is under Files it describes.");
    expect(await says({ ...SAID, files: [file("a.sh")], elsewhere: 2 })).toContain(there);
    expect(await says({ ...SAID, together: 1, elsewhere: 2 })).toContain(there);
    expect(await says({ ...SAID, why: "no", elsewhere: 2 })).toContain(there);
    expect(await says(SAID)).not.toContain("other repositories");
  });

  it("says of a folder in its sources what changed in it, a file at a time or how many", async () => {
    expect(await says({ ...SAID, named: 1, folders: 1 })).toBe("The folder it names hasn't changed since it was verified on 2026-10-01. Check the rest of what it says.");
    expect(await says({ ...SAID, folders: 3 })).toMatch(/^None of the 3 folders it names changed since /);
    const pay = file("services/pay", { files: 12, commits: 7, url: "https://github.com/acme/shop/commits/abc/services/pay?since=2026-10-01" });
    expect(await says({ ...SAID, folders: 1, files: [pay] })).toBe("1 of the 3 files and folders it names changed since it was verified on 2026-10-01: services/pay: 12 files in 7 commits, the last on 2026-10-10");
    expect(await says({ ...SAID, named: 1, folders: 1, files: [{ ...pay, commits: 1 }] })).toBe("The folder it names changed since it was verified on 2026-10-01: services/pay: 12 files in 1 commit, on 2026-10-10");
    expect(await says({ ...SAID, named: 1, folders: 1, files: [{ ...pay, change: "removed" }] })).toContain("services/pay: removed on 2026-10-10");
    expect(await says({ ...SAID, named: 1, files: [file("services/pay/new.sh", { change: "added" })] })).toContain("services/pay/new.sh: added on 2026-10-10");
    // One added is there: only what isn't is left out of the rail.
    await says({ ...SAID, files: [file("services/pay/new.sh", { change: "added" }), file("a.sh", { change: "removed" })] });
    expect([...told.at(-1)!]).toEqual(["a.sh"]);
  });

  it("says nothing of a page that names no file, and which files it didn't count", async () => {
    expect(await says({ since: null })).toBe("");
    expect(await says({ ...SAID, named: 0, busy: ["package.json"] })).toBe("Not counted, since it changes all the time: package.json.");
    expect(await says({ ...SAID, busy: ["package.json", "go.mod"] })).toMatch(/what it says\. ?Not counted, since they change all the time: package\.json, go\.mod\.$/);
  });

  it("tells the page which files that aren't there it lists, so the rail doesn't, and takes that back as it goes", async () => {
    await says({ ...SAID, named: 9, files: [file("a.sh", { change: "removed" }), file("b.sh"), file("c.sh", { change: "moved", to: "ops/c.sh" }), ...[1, 2, 3].map((n) => file(`${n}.sh`, { change: "removed" }))] });
    expect([...told.at(-1)!]).toEqual(["a.sh", "c.sh", "1.sh", "2.sh"]);
    root!.querySelector("button")!.click();
    await vi.waitFor(() => expect([...told.at(-1)!]).toEqual(["a.sh", "c.sh", "1.sh", "2.sh", "3.sh"]));
    render(null, root!);
    await vi.waitFor(() => expect([...told.at(-1)!]).toEqual([]));
  });

  it("lists the first few of many, and the rest when asked", async () => {
    await says({ ...SAID, named: 9, files: Array.from({ length: 7 }, (_, n) => file(`f${n}.sh`)) });
    expect(root!.querySelectorAll("li")).toHaveLength(5);
    const more = root!.querySelector("button")!;
    expect(more.textContent).toBe("Show 2 more");
    more.click();
    await vi.waitFor(() => expect(root!.querySelectorAll("li")).toHaveLength(7));
    expect(root!.querySelector("button")).toBeNull();
  });
});
