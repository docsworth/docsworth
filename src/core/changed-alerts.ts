import { type AlertRule, alertsIn, FILE_MAX, rulesText, TOO_BIG } from "./alerts.js";
import type { GitRunner } from "./git.js";
import { readBlobs } from "./history.js";

// Which alerts a change touches, for `docsworth affected`: each rules file it changes is read as it was and as it is,
// both from git, by `docsworth alerts`' own reader. A file has fifty alerts, and one edit is about one of them.

/** One side of a changed file, as git's tree has it. */
interface Side {
  path: string;
  mode: string;
  blob: string;
}
/** `was` is null for a file the change adds, and `is` for one it takes away. A moved one's have two paths. */
export interface ChangedFile {
  was: Side | null;
  is: Side | null;
}

export interface ChangedAlert {
  file: ChangedFile;
  alert: string;
  /** Its link as it is now; for one that's gone, as it was. */
  link: string | null;
  change: "changed" | "added" | "removed";
}

/** A Helm chart's template, by what only one has. It's no YAML until it's rendered, and that isn't here. */
const isChart = (text: string) => text.includes("{{") && /\.(?:Values|Release|Chart)\b|\{\{-?\s*include\b/.test(text);

/** What `docsworth alerts` reads in a folder. */
const RULES_FILE = /\.ya?ml$/i;

type Rule = AlertRule & { file: ChangedFile; at: number };

/**
 * The alerts that `files` change: added, removed, or whose rule says something else. A rule that's laid out in another way,
 * or moved in its file or to another of them, is the same. `unread`: files that may hold alerts, and can't be compared; not a chart's
 * templates, which would be said on every change to a chart, and can't be put right.
 */
export async function changedAlerts(git: GitRunner, top: string, files: ChangedFile[]): Promise<{ changed: ChangedAlert[]; unread: { file: ChangedFile; why: string }[] }> {
  const rules = (side: Side | null) => (side && RULES_FILE.test(side.path) ? side : null);
  const pairs = files.map((file) => ({ file, was: rules(file.was), is: rules(file.is) })).filter(({ was, is }) => was?.blob !== is?.blob);
  const texts = await readBlobs(git, top, pairs.flatMap(({ was, is }) => [was, is].flatMap((side) => side?.blob ?? [])), FILE_MAX, rulesText);
  /** `named`: the file's other side holds rules, so this one isn't passed over for having none of the words that rules have. */
  const read = (side: Side | null, named = false): { rules: AlertRule[]; held?: boolean; problem: string | null } => {
    if (!side) return { rules: [], problem: null };
    // A link's text is only where it leads: read as rules, it would hold none, and each alert there would be a new one.
    if (!side.mode.startsWith("100")) return { rules: [], problem: "is a symbolic link" };
    const text = texts.get(side.blob);
    return text === undefined ? { rules: [], problem: `${TOO_BIG}, or git doesn't have it here` } : alertsIn(text, named, true);
  };

  const unread: { file: ChangedFile; why: string }[] = [];
  const [before, after]: [Rule[], Rule[]] = [[], []];
  pairs.forEach(({ file, ...sides }, at) => {
    let [was, is] = [read(sides.was), read(sides.is)];
    if (was.held && !is.held) is = read(sides.is, true);
    if (is.held && !was.held) was = read(sides.was, true);
    // With one side read in part, what's missing from it would pass for added or removed.
    const why = is.problem ?? (was.problem && `${was.problem} (before the change)`);
    if (why && isChart(texts.get((is.problem ? sides.is : sides.was)!.blob) ?? "")) return;
    if (why) return void unread.push({ file, why });
    for (const r of was.rules) before.push({ ...r, file, at });
    for (const r of is.rules) after.push({ ...r, file, at });
  });

  let [old, now] = [before, after];
  /** Takes out of both the rules they share by `key`, each as often as both have it, and gives them as they are now. */
  const match = (key: (r: Rule) => string): Rule[] => {
    const [shared, rest] = split(now, old, key);
    [old, now] = [split(old, now, key)[1], rest];
    return shared;
  };
  /** An alert as `docsworth alerts` lists it: two with one name are told apart by their link. */
  const entry = (r: Rule) => JSON.stringify([r.at, r.alert, r.link]);
  match((r) => `${r.at} ${r.digest}`);
  match((r) => r.digest!); // the same rule in another file, only once its own has none
  const changed = [...match(entry), ...match((r) => JSON.stringify([r.at, r.alert]))];
  // One rule more or less of an alert that has others, one for each severity say, changes it.
  const [had, has] = [new Set(before.map(entry)), new Set(after.map(entry))];
  const say = (change: ChangedAlert["change"]) => ({ file, alert, link }: Rule): ChangedAlert => ({ file, alert, link, change });
  return {
    changed: [...changed.map(say("changed")), ...now.map((r) => say(had.has(entry(r)) ? "changed" : "added")(r)), ...old.map((r) => say(has.has(entry(r)) ? "changed" : "removed")(r))],
    unread,
  };
}

/** `rules` in two: those that `others` has too by `key`, each as often as it does, and the rest. */
function split(rules: Rule[], others: Rule[], key: (r: Rule) => string): [shared: Rule[], rest: Rule[]] {
  const left = new Map<string, number>();
  for (const r of others) left.set(key(r), (left.get(key(r)) ?? 0) + 1);
  const [shared, rest]: [Rule[], Rule[]] = [[], []];
  for (const r of rules) {
    const n = left.get(key(r)) ?? 0;
    if (n) left.set(key(r), n - 1);
    (n ? shared : rest).push(r);
  }
  return [shared, rest];
}
