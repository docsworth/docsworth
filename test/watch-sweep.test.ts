import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepoLoader, WATCH_SWEEP_MS } from "../src/core/service.js";
import { INDEX, makeRepo, page, untilReported, WATCH_START_MS } from "./helpers.js";

// macOS's watcher misses changes and doesn't say so: a write before a new watch stream runs, and
// the events fseventsd or the kernel drops. A call of a watching loader stats the pages at most
// every WATCH_SWEEP_MS and loads again when they changed. A faked Date, and tests that never yield
// to the event loop, keep any report of the watcher's out, so only the sweep can see these.

/** Runs after the real loadRepo has read the pages, before the loader takes its result. */
const hook = vi.hoisted(() => ({ afterRead: null as null | (() => void) }));
vi.mock("../src/core/repo.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/core/repo.js")>();
  return {
    ...real,
    loadRepo: (...args: Parameters<typeof real.loadRepo>) => {
      const repo = real.loadRepo(...args);
      hook.afterRead?.();
      return repo;
    },
  };
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  hook.afterRead = null;
  vi.useRealTimers();
  cleanups.splice(0).forEach((c) => c());
});

function watching() {
  vi.useFakeTimers({ toFake: ["Date"] });
  const repo = makeRepo({ ...INDEX, "knowledge/x.md": page({ id: "x", title: "Old title" }) });
  const loader = new RepoLoader(repo.root);
  cleanups.push(repo.cleanup, () => loader.close());
  loader.watch();
  return { root: repo.root, loader };
}

describe("a watching loader's sweep finds what its watcher missed", () => {
  it.each<[string, (root: string) => void, (l: RepoLoader) => boolean]>([
    ["a page written as the watcher starts", (root) => writeFileSync(join(root, "knowledge/new.md"), page({ id: "new", title: "New" })), (l) => l.current().repo.byId.has("new")],
    ["a page removed", (root) => rmSync(join(root, "knowledge/x.md")), (l) => !l.current().repo.byId.has("x")],
    ["a page renamed", (root) => renameSync(join(root, "knowledge/x.md"), join(root, "knowledge/y.md")), (l) => l.current().repo.byPath.has("knowledge/y.md")],
    // The same size: the times say it changed.
    ["a page rewritten", (root) => writeFileSync(join(root, "knowledge/x.md"), page({ id: "x", title: "New title" })), (l) => l.current().repo.byId.get("x")?.title === "New title"],
  ])("%s, on the first call WATCH_SWEEP_MS after the last look", (_, change, seen) => {
    const { root, loader } = watching();
    const loads = loader.loads;
    change(root);
    vi.advanceTimersByTime(WATCH_SWEEP_MS - 1);
    expect(seen(loader), "1 ms early").toBe(false);
    expect(loader.loads).toBe(loads);
    vi.advanceTimersByTime(1);
    expect(seen(loader)).toBe(true);
    expect(loader.loads).toBe(loads + 1);
  });

  it("loads nothing again when nothing changed", () => {
    const { loader } = watching();
    const loads = loader.loads;
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(WATCH_SWEEP_MS);
      loader.current();
    }
    expect(loader.loads).toBe(loads);
  });

  // The pages are stamped before they are read: a page written after it was read, before the
  // load is taken, differs from the stamp, so the next sweep loads it.
  it("finds a page written while the pages were being read", () => {
    const { root, loader } = watching();
    hook.afterRead = () => {
      hook.afterRead = null;
      writeFileSync(join(root, "knowledge/x.md"), page({ id: "x", title: "New title" }));
    };
    loader.invalidate();
    expect(loader.current().repo.byId.get("x")?.title).toBe("Old title");
    vi.advanceTimersByTime(WATCH_SWEEP_MS);
    expect(loader.current().repo.byId.get("x")?.title).toBe("New title");
  });

  it("looks for nothing once closed", () => {
    const { root, loader } = watching();
    loader.close();
    writeFileSync(join(root, "knowledge/new.md"), page({ id: "new", title: "New" }));
    vi.advanceTimersByTime(10 * WATCH_SWEEP_MS);
    expect(loader.current().repo.byId.has("new")).toBe(false);
  });
});

// On Linux, Node's own recursive watch follows each file it finds, and a path it has met it never looks at again:
// once a page had been replaced (as Docsworth saves one, and as git writes one), nothing more that happened there
// was reported, its removal included, and each change waited for the sweep (Node 20 to 22; 2027-01-02).
describe("the watcher reports each change, whatever came before it", () => {
  it("to a page replaced, removed and made again, and in a folder made, moved and made again", { timeout: 2 * WATCH_START_MS }, async () => {
    const repo = makeRepo({ ...INDEX, "knowledge/runbooks/x.md": page({ id: "x", title: "X" }) });
    cleanups.push(repo.cleanup);
    const loader = new RepoLoader(repo.root);
    cleanups.push(() => loader.close());
    const at = (path: string) => join(repo.root, "knowledge", path);
    let n = 0;
    const write = (path: string) => writeFileSync(at(path), page({ id: "x", title: `X ${n++}` }));
    const replace = (path: string) => {
      write(`${path}.tmp`);
      renameSync(at(`${path}.tmp`), at(path));
    };
    const remake = (path: string) => {
      rmSync(at(path), { force: true });
      write(path);
    };
    const folder = (path: string) => {
      rmSync(at(path.split("/").slice(0, 2).join("/")), { recursive: true, force: true });
      mkdirSync(at(path), { recursive: true });
    };
    const move = (from: string, to: string) => {
      if (existsSync(at(to))) renameSync(at(to), at(from));
      renameSync(at(from), at(to));
    };
    const X = "runbooks/x.md";
    // Each can be done again, and is until it's reported: macOS can drop a report.
    const steps: [string, () => void][] = [
      ["written", () => write(X)],
      ["replaced", () => replace(X)],
      ["written, once replaced", () => write(X)],
      ["replaced again", () => replace(X)],
      ["removed and made again, as git does", () => remake(X)],
      ["written, once made again", () => write(X)],
      ["a folder made", () => folder("new")],
      ["a page in it", () => write("new/y.md")],
      ["that page written", () => write("new/y.md")],
      ["the folder made again", () => folder("new")],
      ["a page in the one made again", () => write("new/y.md")],
      ["a folder two deep", () => folder("new/a/b")],
      ["a page in it, two deep", () => write("new/a/b/z.md")],
      ["the folders above it moved", () => move("new", "moved")],
      ["a page where they are now", () => write("moved/a/b/z.md")],
      ["a folder removed", () => (mkdirSync(at("moved"), { recursive: true }), rmSync(at("moved"), { recursive: true }))],
      ["a page elsewhere, after that", () => write(X)],
    ];
    loader.watch();
    await untilReported(at(""), () => loader.live);
    /** Nothing reported for a while: what's reported next is the next step's. */
    const quiet = async () => {
      for (let still = 0; still < 4; still++) {
        if (loader.pending) still = 0;
        loader.current();
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    for (const [what, step] of steps) {
      await quiet();
      const end = Date.now() + 15_000;
      step();
      for (let i = 1; !loader.pending; i++) {
        expect(Date.now(), `not reported: ${what}`).toBeLessThan(end);
        if (i % 40 === 0) step();
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  });

  // Linux watches a new folder a moment after it's told of it. What's put there in that moment is told of by one more
  // report, once the folder is watched, or a call made between would answer without it till the sweep.
  // (A folder once moved goes by the name it was first watched under, in what it says of itself.)
  it.each<[string, ((at: (path: string) => string, n: number) => void)[]]>([
    ["made", [(at, n) => mkdirSync(at(`new-${n}`))]],
    ["removed and made again, once moved", [
      (at, n) => mkdirSync(at(`old-${n}`)),
      (at, n) => renameSync(at(`old-${n}`), at(`new-${n}`)),
      (at, n) => (rmSync(at(`new-${n}`), { recursive: true }), mkdirSync(at(`new-${n}`))),
    ]],
  ])("loads a page put in a folder just after it was %s, with no sweep", { timeout: WATCH_START_MS + 60_000 }, async (_, steps) => {
    const repo = makeRepo(INDEX);
    cleanups.push(repo.cleanup);
    const loader = new RepoLoader(repo.root);
    cleanups.push(() => loader.close());
    const at = (path: string) => join(repo.root, "knowledge", path);
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    loader.watch();
    await untilReported(at(""), () => loader.live);
    vi.useFakeTimers({ toFake: ["Date"] }); // so that no sweep comes due
    for (let n = 0; n < 5; n++) {
      const write = () => writeFileSync(at(`new-${n}/p.md`), page({ id: `p-${n}`, title: "P" }));
      for (const step of steps) {
        await wait(200); // what came before is told of, and watched
        loader.current();
        step(at, n);
      }
      for (let i = 0; !loader.pending && i < 400; i++) await wait(1); // told of the folder (or, on macOS, not)
      loader.current();
      write();
      for (let i = 1; !loader.current().repo.byId.has(`p-${n}`); i++) {
        expect(i, "25 ms looks at it").toBeLessThan(400);
        if (i % 80 === 0 && process.platform === "darwin") write(); // as above: a report dropped
        await wait(25);
      }
    }
  });
});
