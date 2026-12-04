import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepoLoader, WATCH_SWEEP_MS } from "../src/core/service.js";
import { INDEX, makeRepo, page } from "./helpers.js";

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
