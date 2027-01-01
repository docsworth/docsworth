import type { PageType } from "./types.js";

// Folders under the knowledge root, as the app names them: `.` is the root, `a/b` one below it.

/** The folders from the root down to `path`'s own: `.`, `a`, `a/b`. */
export function foldersOf(path: string, knowledgeRoot: string): string[] {
  const root = knowledgeRoot.replace(/\/+$/, "");
  if (!path.startsWith(`${root}/`)) return ["."];
  const parts = path.slice(root.length + 1).split("/").slice(0, -1);
  return [".", ...parts.map((_, i) => parts.slice(0, i + 1).join("/"))];
}

/** The root and each folder down to `folder`, itself the last, as `foldersOf` gives a page's. */
export const foldersTo = (folder: string): string[] => (folder === "." ? ["."] : [".", ...folder.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"))]);

/** A folder's page in the app. A query, not a path: the server answers only a path with no dot in it with the app. */
export const folderHref = (folder: string) => (folder === "." ? "/folder" : `/folder?${new URLSearchParams({ path: folder })}`);

/** The types Capture offers: ADRs are written by hand. */
export const CAPTURE_TYPES = ["runbook", "service", "guide", "policy"] as const satisfies readonly PageType[];
export type CaptureType = (typeof CAPTURE_TYPES)[number];

/** The type a folder's pages have, by the layout in docs/format-spec.md; any other folder holds any type. */
const FOLDER_TYPES: Readonly<Record<string, PageType>> = { runbooks: "runbook", services: "service", decisions: "adr", onboarding: "guide", guides: "guide", policies: "policy" };

/** Where a new page starts, from Capture's URL; "" for what it doesn't say. */
export interface NewPagePlace {
  dir: string;
  type: CaptureType | "";
  /** Its title, where someone searched for it and found none. */
  title?: string;
}

/**
 * Capture's place for a new page in `folder`, or null where it can't put one: at the root (the server
 * takes no page there), and among the ADRs. `services` gives its type alone: a new service gets a
 * folder of its own there, which naming the directory would stop.
 */
export function newPageHref(folder: string): string | null {
  const top = folder.split("/")[0]!;
  const type = Object.hasOwn(FOLDER_TYPES, top) ? FOLDER_TYPES[top]! : null;
  if (folder === "." || type === "adr") return null;
  return `/capture?${new URLSearchParams({ ...(folder === "services" ? {} : { dir: folder }), ...(type ? { type } : {}) })}`;
}

const MAX_TITLE = 200;
/** What someone searched for, as a title: on one line, without the quotes that keep words together. */
const titleOf = (words: string) => words.replace(/"/g, " ").replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, MAX_TITLE).trim();

/** Capture for a page no search found, `words` its title, in the folder and of the type searched where Capture takes them; null for no words. */
export function startPageHref(words: string, { folder, type }: { folder: string; type: string }): string | null {
  const title = titleOf(words);
  if (!title) return null;
  const q = new URLSearchParams((folder && newPageHref(folder)?.split("?")[1]) || "");
  if (CAPTURE_TYPES.includes(type as CaptureType)) q.set("type", type);
  q.set("title", title);
  return `/capture?${q}`;
}

/** The place a Capture URL names, each part dropped unless it could be one: a link can come from anywhere. */
export function newPagePlace(search: string): NewPagePlace {
  const q = new URLSearchParams(search);
  const dir = q.get("dir") ?? "";
  const type = q.get("type") as CaptureType;
  const clean = dir.length <= 200 && !dir.includes("\\") && dir.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
  const title = titleOf(q.get("title") ?? "");
  return { dir: clean ? dir : "", type: CAPTURE_TYPES.includes(type) ? type : "", ...(title ? { title } : {}) };
}
