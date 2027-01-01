import { mkdirSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { expect, it } from "vitest";
import { GIT } from "../src/core/git.js";
import { loadRepo } from "../src/core/repo.js";
import { type SinceVerified, sinceVerified } from "../src/core/since-verified.js";
import { doc, kb } from "./changed-fixture.js";
import { NOW } from "./helpers.js";

// What's told of the files a page names, on random small histories: each file once, wherever it went, and none that changed left out. What's
// expected is counted here from the files before and after and the commits between, by what docs/format-spec.md says, and not by how it's worked out.
// Every case is a page and a folder of its own in one repository, so git is asked once for them all. Some files are where the page's reader can't see:
// each case is asked again of a repository where those were never made, and has to have the same answer.

const CASES = 90;
/** How many files a look reads: few, so that some cases have more. */
const READ = 3;
const SEEDS = [1, 2, 3];
const DAYS = 5;
/** Commits before the page was verified: with those after, enough for a file to be one that's always changing. */
const EARLIER = 27;
const OFTEN = 7;

type Files = Map<string, string>;
interface Case {
  id: string;
  /** Folders in its `sources`, or a file; and the paths its text has: whole, or the end of one from a folder on. */
  sources: string[];
  text: string[];
  before: Files;
  /** What the last few commits before that each touched. */
  often: Set<string>;
  /** Each day's: what's there after it, the paths it touched, and whether it changed the page too. */
  days: { files: Files; touched: Set<string>; withPage: boolean }[];
}
const HIDDEN = "/hid/";
const hides = (path: string) => path.includes(HIDDEN);

/** A generator whose products a double holds: `Math.imul` would end in a loop of a few thousand draws. */
function draws(seed: number) {
  let at = seed;
  const below = (n: number) => (at = (at * 48271) % 2147483647) % n;
  return { below, chance: (percent: number) => below(100) < percent, one: <T,>(of: readonly T[]) => of[below(of.length)]! };
}

const changedIn = (was: Files, is: Files) => new Set([...was.keys(), ...is.keys()].filter((path) => was.get(path) !== is.get(path)));

/** The same history, where what its reader can't see was never made. */
function inSight(c: Case): Case {
  const of = (files: Files): Files => new Map([...files].filter(([path]) => !hides(path)));
  let was = of(c.before);
  const days = c.days.map((d) => {
    const files = of(d.files);
    const touched = changedIn(was, files);
    was = files;
    return { files, touched, withPage: d.withPage };
  });
  return { ...c, before: of(c.before), often: new Set([...c.often].filter((path) => !hides(path))), days };
}

function history(id: string, { below, chance, one }: ReturnType<typeof draws>): Case {
  const dirs = ["pay", "pay/in", "new", "pay/in/hid", "new/hid", "pay", "out"].map((dir) => `${id}/${dir}`);
  const fresh = () => `${one(dirs)}/${1 + below(5)}-${id}.sh`; // a name of this case alone, or a move could be to another's
  let line = 0;
  const lines = (n: number) => Array.from({ length: n }, () => `${id} line ${++line}\n`).join("");
  /** A file's text: its own, or most of it the same as the others' of its kind. */
  const words = (): string => (chance(15) && files.size ? one([...files.values()]) : chance(60) ? Array.from({ length: 5 }, (_, n) => `${id} same ${n}\n`).join("") + lines(1) : lines(6));
  let files: Files = new Map();
  for (let n = 1 + below(12); n > 0; n--) files.set(fresh(), words());
  // Now and then one has more than are listed a file at a time, and goes whole: elsewhere, or for good.
  const crowded = chance(20) ? dirs[below(3)]! : null;
  if (crowded) for (let n = 1; n <= 6 + below(2); n++) files.set(`${crowded}/${n}-${id}.sh`, words());
  const before = files;
  const seen = new Set(files.keys());
  const days = Array.from({ length: 1 + below(DAYS) }, () => {
    const was = files;
    files = new Map(was);
    // All that's in sight in a folder goes at once, now and then: what's left in it isn't.
    const emptied = crowded && chance(15) ? crowded : chance(10) ? one(dirs) : null;
    for (const path of was.keys()) if (emptied && path.startsWith(`${emptied}/`) && !hides(path)) files.delete(path);
    // Or a folder moves whole, or something is done to all that's in it.
    const goes = crowded && chance(30) ? crowded : null;
    const [from, into] = [goes ?? one(dirs), goes && chance(60) ? `${id}/payments` : one(dirs)];
    if (goes || chance(12)) for (const [path, text] of [...files]) if (from !== into && path.startsWith(`${from}/`) && !path.startsWith(`${into}/`) && !files.has(into + path.slice(from.length))) files.delete(path), files.set(into + path.slice(from.length), text);
    const all = one(dirs);
    if (chance(12)) for (const [path, text] of [...files]) if (path.startsWith(`${all}/`)) files.set(path, text + lines(1));
    for (let ops = chance(30) ? 8 : 1 + below(3); ops > 0; ops--) {
      const path = files.size ? one([...files.keys()]) : fresh();
      const text = files.get(path) ?? words();
      const kind = below(10);
      const to = kind < 5 && chance(25) ? one([...seen]) : kind < 5 ? `${one(dirs)}/${chance(60) ? posix.basename(path) : posix.basename(fresh())}` : fresh();
      if (kind < 5 && !files.has(to)) files.delete(path), files.set(to, kind < 2 ? text + lines(1) : text);
      else if (kind < 7) files.set(path, text + lines(1));
      else if (kind < 8) files.delete(path);
      else if (!files.has(to)) files.set(to, words());
    }
    for (const path of files.keys()) seen.add(path); // to come back to
    return { files, touched: changedIn(was, files), withPage: chance(30) };
  });
  const sources = dirs.slice(0, 4).filter((dir) => chance(dir.endsWith("/hid") ? 15 : 65));
  if (chance(25)) sources.push(one([...seen])); // a file
  return { id, sources: sources.length ? sources : [dirs[0]!], text: [...new Set(Array.from({ length: below(4) }, () => one([...seen]).slice(chance(30) ? id.length + 1 : 0)))], before, often: new Set(chance(35) ? [one([...seen]), one([...seen])] : []), days };
}

interface Told {
  /** Each file told of, as `path changed|added|removed|moved > to`, then how many commits touched it and the last one's day; and a folder, with how many files. */
  rows: string[];
  busy: string[];
  named: number;
  together: number;
}

/**
 * What should be told, null for nothing: counted from each file's commits, by the sentences of docs/format-spec.md ("Files a page names that changed since
 * it was verified"), each beside what comes of it.
 */
function plain({ sources: given, text, before, often, days }: Case): Told | null {
  const after = days.at(-1)!.files;
  const isIn = (folder: string, path: string) => path.startsWith(`${folder}/`);
  // A file in its `sources`, or by its path in its text, or by how that ends where one file's does (`docsworth affected`). It's one there is now, or was then.
  const find = (p: string, files: Files) => {
    if (files.has(p)) return p;
    const ends = [...files.keys()].filter((f) => f.endsWith(`/${p}`));
    return ends.length === 1 ? ends[0]! : null;
  };
  const words = [...text, ...given.filter((s) => s.endsWith(".sh"))].map((p) => ({ whole: before.has(p) || after.has(p), then: find(p, before), now: find(p, after) }));
  const sources = given.filter((s) => [...before.keys(), ...after.keys()].some((p) => isIn(s, p)));
  const inFolder = (path: string) => sources.some((s) => isIn(s, path));
  const went = [...before.keys()].filter((p) => !after.has(p));
  const came = [...after.keys()].filter((p) => !before.has(p));
  const share = (a: string, b: string) => {
    const [x, y] = [a, b].map((t) => t.split("\n").filter(Boolean)) as [string[], string[]];
    return x.filter((l) => y.includes(l)).length / Math.max(x.length, y.length);
  };
  // "Moved is a file that's gone where one that came since has the same text: of its name first, the one whose path ends most like its own, else of any."
  const to = new Map<string, string>();
  const free = (q: string) => ![...to.values()].includes(q);
  const ending = (a: string, b: string) => {
    const [x, y] = [a, b].map((p) => p.split("/").reverse()) as [string[], string[]];
    return x.findIndex((name, n) => name !== y[n]);
  };
  for (let least = 9; least >= 0; least--)
    for (const p of went.toSorted()) {
      const q = to.has(p) ? undefined : came.toSorted().find((c) => free(c) && after.get(c) === before.get(p) && ending(p, c) >= least);
      if (q) to.set(p, q);
    }
  // "Of what's left, [...] its name and at least half of its lines, and no other on either side does." Of more that went from its folders than one look
  // reads, that's asked only of those its words name.
  const left0 = { went: went.filter((p) => !to.has(p)), came: came.filter((q) => ![...to.values()].includes(q)) };
  const alike = left0.went.flatMap((p) => left0.came.filter((q) => posix.basename(p) === posix.basename(q) && share(before.get(p)!, after.get(q)!) >= 0.5).map((q) => [p, q] as const));
  const reads = went.filter(inFolder).length <= READ;
  for (const [p, q] of alike) if (alike.filter(([a, b]) => a === p || b === q).length === 1 && (reads || words.some((w) => w.then === p))) to.set(p, q);
  /** What its words name, each file by where it's told of. */
  const names = new Set<string>();
  /** "One that isn't there now is always listed where the page names it": those its words don't find elsewhere. */
  const missed = new Set<string>();
  /** A file that moved, and that its words find where it is now: there, there's nothing in them to put right, and it's one that changed if it did. */
  const followed = new Map<string, string>();
  const whole0 = new Set(words.flatMap((w) => (w.whole ? [w.then, w.now] : [])));
  for (const { then, now } of words) {
    const isFollowed = then !== null && now !== null && then !== now && to.get(then) === now;
    if (isFollowed && !inFolder(then) && !inFolder(now)) names.add(now), followed.set(now, then);
    else if (isFollowed) names.add(then); // a file of a folder, before or after, is told of where it was, as any is
    else for (const p of [then, now]) if (p !== null) names.add(p), p === then && !after.has(p) && missed.add(p);
  }
  const concerns = (path: string) => names.has(path) || inFolder(path);
  for (const [p] of [...to]) if (!missed.has(p) && !inFolder(p) && !(names.has(p) && !after.has(p))) to.delete(p); // none of its

  interface Commit {
    day: number;
    withPage: boolean;
  }
  const commitsAt = (path: string, from = 0): Commit[] => days.flatMap((d, day) => (day >= from && d.touched.has(path) ? [{ day, withPage: d.withPage }] : []));
  /** Of a file that came: those since it did, for the last time where it went again in between. */
  const sinceItCame = (path: string) => commitsAt(path, days.findLastIndex((d, n) => d.files.has(path) && !(days[n - 1]?.files ?? before).has(path)));
  /** "A file is told of once, and one that moved where it was, whatever names its new place too." */
  const from = new Map([...to].map(([p, q]) => [q, p]));
  const file = (p: string) => from.get(p) ?? p;
  const nameIt = new Set([...names].map(file));

  /** What's said of a file, by where it was; `with the page`; null for none. */
  const said = (p: string): { change: string; commits: Commit[] } | "with the page" | null => {
    if (before.get(p) === after.get(p)) return null; // "Not [...] one undone since."
    if (followed.has(p) && before.get(followed.get(p)!) === after.get(p)) return null;
    const its = before.has(p) ? commitsAt(p) : sinceItCame(p);
    const apart = its.filter((c) => !c.withPage);
    if (!after.has(p)) {
      // "What isn't counted: a file that changed only in commits that changed the page too", where it was or where it is.
      const only = [...its, ...(to.has(p) ? sinceItCame(to.get(p)!) : [])].every((c) => c.withPage);
      // "One that isn't there now is always listed, since the page still names it": by its name, and not only its folder's.
      if (only && !missed.has(p)) return "with the page";
      // "For one that moved or is gone, that's the commit that took it from where the page names it", of all that touched it there.
      if (!to.has(p)) return { change: "removed", commits: its };
      // "Where its text isn't what it was, it's said (`edited`)."
      const edited = before.get(p) !== after.get(to.get(p)!);
      return { change: `moved > ${to.get(p)}${edited ? " and edited" : ""}`, commits: its };
    }
    // "[A folder] is each file in it that changed, was added or is gone." One that only its own name stands for isn't changed by coming.
    if (!before.has(p) && !inFolder(p) && !followed.has(p)) {
      if (!whole0.has(p)) return null; // found by how its path ends: a new file, and not one the page can have meant
      const later = its.slice(1);
      return !later.length ? null : later.every((c) => c.withPage) ? "with the page" : { change: "changed", commits: later.filter((c) => !c.withPage) };
    }
    if (!apart.length) return "with the page";
    return { change: !before.has(p) && !followed.has(p) && its.length === 1 ? "added" : "changed", commits: apart };
  };
  // "A file changed by 6 or more of the last 30 commits is named apart (`busy`), unless it's in `sources`, or moved from there": one that's there still.
  const times = (p: string) => (often.has(p) ? OFTEN : 0) + (before.has(p) || often.has(p) ? 1 : 0) + days.filter((d) => d.touched.has(p)).length;
  const busy = [...nameIt].filter((p) => after.has(p) && said(p) !== null && times(p) >= 6 && !inFolder(p) && !given.includes(p));
  for (const p of busy) nameIt.delete(p);
  const isTold = (f: string) => typeof said(f) === "object" && said(f) !== null;
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((p) => file(p) === p && concerns(p) && said(p) !== null && !busy.includes(p));
  // Which folders are told of whole: the fewest that leave each other one with five files at most to list.
  const ways = Array.from({ length: 1 << sources.length }, (_, n) => sources.filter((_, i) => n & (1 << i))).sort((a, b) => a.length - b.length);
  const left = (folder: string, whole: string[]) =>
    changed.filter((f) => {
      if (isIn(folder, f)) return true;
      const listed = nameIt.has(f) || sources.some((s) => isIn(s, f) && !whole.includes(s));
      return from.get(to.get(f) ?? "") === f && isIn(folder, to.get(f)!) && !listed;
    });
  const whole = ways.find((w) => sources.every((s) => w.includes(s) === left(s, w).filter(isTold).length > 5))!;

  const row = (what: string, change: string, commits: Commit[]) => `${what} ${change} x${new Set(commits.map((c) => c.day)).size} 2026-10-0${2 + Math.max(...commits.map((c) => c.day))}`;
  const each = new Set(nameIt);
  for (const s of sources) if (!whole.includes(s) && left(s, whole).some(isTold)) for (const f of left(s, whole)) each.add(f);
  const told = (f: string) => said(f) as { change: string; commits: Commit[] };
  const rows = [...each].filter(isTold).map((f) => row(f, told(f).change, told(f).commits));
  let [named, together] = [each.size, [...each].filter((f) => said(f) === "with the page").length];
  for (const s of sources) {
    const its = left(s, whole);
    const touched = [...before.keys(), ...after.keys()].some((p) => isIn(s, p) && before.get(p) !== after.get(p));
    if (touched && its.every((f) => each.has(f))) continue; // told of already, or listed just now
    named++;
    // "One that isn't there now is always listed where the page names it", a folder too, with all its files.
    const isGone = its.length > 0 && ![...after.keys()].some((p) => isIn(s, p));
    if (!isGone && !its.some(isTold)) {
      if (its.length) together++;
      continue;
    }
    // "Where more than five changed, it's the folder once, with how many: those the page names by themselves too, but not one that came from elsewhere and is told
    // of there. Its commits are those that touched any file in it that changed, where that was or where it is, but not those that changed the page too." (Unless there are no others.)
    const its0 = [...new Set([...before.keys(), ...after.keys()])].filter((p) => isIn(s, p) && before.get(p) !== after.get(p));
    const every = its0.map(file);
    const touching = every.flatMap((p) => [...(before.has(p) ? commitsAt(p) : sinceItCame(p)), ...(to.has(p) ? sinceItCame(to.get(p)!) : [])]);
    const apart = touching.filter((c) => !c.withPage);
    const files = `${(isGone ? its : its.filter(isTold)).length} files`;
    if (!isGone) rows.push(row(s, `${files} changed`, apart.length ? apart : touching));
    // "Of a folder that isn't there now, they're those that touched its files where they were, the page's own too: the last is the one that took them."
    else rows.push(row(s, `${files} removed`, its0.flatMap((p) => commitsAt(p))));
  }
  return named || busy.length ? { rows: rows.sort(), busy: busy.sort(), named, together } : null;
}

const got = (s: SinceVerified): Told => ({
  rows: s.files.map((f) => `${f.path} ${f.files ? `${f.files} files ` : ""}${f.change}${f.to ? ` > ${f.to}` : ""}${f.edited ? " and edited" : ""} x${f.commits} ${f.day}`).sort(),
  busy: s.busy,
  named: s.named,
  together: s.together,
});
const inWords = (c: Case) => JSON.stringify({ sources: c.sources, text: c.text, often: [...c.often], before: [...c.before.keys()], days: c.days.map((d) => ({ touched: [...d.touched], withPage: d.withPage, there: [...d.files.keys()] })) });

/** What's said of each of `cases`, made in one repository and read from it. */
async function ask(cases: Case[]): Promise<(SinceVerified | null)[]> {
  const k = kb();
  const page = (c: Case, edits: number) => doc(c.id, `${c.text.map((p) => `Run \`${p} --now\`.\n\n`).join("")}${"Again. ".repeat(edits)}End.\n`, { sources: c.sources.map((path) => ({ repo: "acme/knowledge", path, commit: "a".repeat(40) })) });
  k.put("2026-10-01", { "keep.txt": "0" });
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const edits = cases.map(() => 0);
  const commit = (day: number, changes: string) => `commit refs/heads/main\ncommitter T <t@example.com> ${Date.parse(`2026-10-0${1 + day}T13:00:00Z`) / 1000} +0000\ndata 0\n${changes}\n`;
  const put = (path: string, text: string) => `M 100644 inline ${path}\n${data(text)}`;
  let stream = "";
  for (let n = 0; n < EARLIER; n++)
    stream += commit(0, (n ? "" : "from refs/heads/main^0\n") + put("keep.txt", `earlier ${n}`) + (n < EARLIER - OFTEN ? "" : cases.map((c) => [...c.often].map((path) => put(path, `earlier ${n}\n`)).join("")).join("")));
  const start = (c: Case) => [...c.often].filter((path) => !c.before.has(path)).map((path) => `D ${path}\n`).join("") + [...c.before].map(([path, text]) => put(path, text)).join("");
  stream += commit(0, cases.map((c) => put(`knowledge/${c.id}.md`, page(c, 0)) + start(c)).join(""));
  for (let day = 0; day < DAYS; day++)
    stream += commit(day + 1, put("keep.txt", `${day + 1}`) + cases.map((c, n) => {
      const d = c.days[day];
      if (!d) return "";
      const files = [...d.touched].map((path) => (d.files.has(path) ? put(path, d.files.get(path)!) : `D ${path}\n`)).join("");
      return files + (d.withPage ? put(`knowledge/${c.id}.md`, page(c, ++edits[n]!)) : "");
    }).join(""));
  k.git(["fast-import", "--quiet", "--force"], {}, stream);
  mkdirSync(join(k.root, "knowledge"), { recursive: true });
  for (const [n, c] of cases.entries()) writeFileSync(join(k.root, `knowledge/${c.id}.md`), page(c, edits[n]!));
  const repo = loadRepo(k.root, undefined, { now: NOW });
  const byDay = new Map(k.git(["log", "--format=%H %cs"]).trim().split("\n").reverse().map((line) => line.split(" ").reverse() as [string, string]));
  const answers = (await sinceVerified(GIT, repo, cases.map((c) => ({ page: repo.byId.get(c.id)!, shown: repo.byId.get(c.id)!.body, hides })), { read: READ })).map((a) => a.said);
  for (const f of answers.flatMap((s) => s?.files ?? [])) expect(f.commit, f.path).toBe(byDay.get(f.day));
  return answers;
}

/** An answer to the byte, but for commits' ids. */
const bytes = (s: SinceVerified | null) => JSON.stringify(s && { ...s, compared: undefined, files: s.files.map((f) => ({ ...f, commit: undefined })) });

it.each(SEEDS)("each file is told of once, none that changed is left out, and what's out of sight changes nothing: seed %i", async (seed) => {
  const draw = draws(seed);
  for (let n = 0; n < 10; n++) draw.below(2); // the first of a small seed are small
  const cases = Array.from({ length: CASES }, (_, n) => history(`c${n}`, draw));
  // Random enough to be worth it: few are the same but for their names.
  expect(new Set(cases.map((c) => inWords(c).replaceAll(c.id, ""))).size).toBeGreaterThan(CASES * 0.95);

  const [answers, without] = [await ask(cases), await ask(cases.map(inSight))];
  const wrong: string[] = [];
  for (const [n, c] of cases.entries()) {
    const said = answers[n]!;
    const [is, should] = [said && got(said), plain(inSight(c))];
    const paths = said?.files.flatMap((f) => [f.path, ...(f.to ? [f.to] : [])]) ?? [];
    const what = [
      ...(new Set(paths).size < paths.length ? ["a file twice"] : []),
      ...(bytes(said) !== bytes(without[n]!) ? [`something out of sight shows: ${bytes(said)}\n  without it: ${bytes(without[n]!)}`] : []),
      ...(said?.why || JSON.stringify(is) !== JSON.stringify(should) ? [`counted ${JSON.stringify(is)}\n  should be ${JSON.stringify(should)}`] : []),
    ];
    if (what.length) wrong.push(`${inWords(c)}\n  ${what.join("\n  ")}`);
  }
  // The shortest say most.
  expect(`${wrong.length} of ${CASES}\n${wrong.sort((a, b) => a.length - b.length).slice(0, 3).join("\n")}`).toBe(`0 of ${CASES}\n`);
}, 60_000);
