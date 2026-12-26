import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { planMoves, rewriteLinks } from "../src/core/move.js";
import { cleanups, kb } from "./changed-fixture.js";
import { NOW, page } from "./helpers.js";

// Random histories: pages edited, retitled, verified (by a date, by a record), moved with their links
// rewritten as Docsworth rewrites them, given to other audiences and taken back to drafts; a merge now
// and then. The oracle keeps what each page said when it was verified as words and the ids of the pages
// it links to, never as Markdown or a path, so it can't agree with the code by making its mistakes.
// DOCSWORTH_CHANGED_SOAK=<n> runs n histories in place of three.

const RUNS = Number(process.env.DOCSWORTH_CHANGED_SOAK ?? 3);
const FIRST = Number(process.env.DOCSWORTH_CHANGED_SEED ?? 1);

interface State {
  id: string;
  path: string;
  title: string;
  acl: string;
  status: "canonical" | "draft";
  date: string;
  /** The day of its record, if it has one. */
  recorded?: string;
  /** Each a paragraph: a word, and maybe the id of a page it links to. */
  says: { word: string; to?: string }[];
  body: string;
  /** What it said, and to whom, when it was last verified. */
  verified: { says: string; acl: string };
}

function history(seed: number) {
  let x = seed * 2654435761;
  const rnd = (n: number) => {
    x = (Math.imul(x ^ (x >>> 15), 2246822507) + 0x9e3779b9) | 0;
    return (x >>> 8) % n;
  };
  const pick = <T,>(xs: readonly T[]) => xs[rnd(xs.length)]!;
  const k = kb();
  const pages = new Map<string, State>();
  let day = 0;
  let words = 0;
  const dates = Array.from({ length: 60 }, (_, i) => new Date(Date.UTC(2026, 8, 3 + i)).toISOString().slice(0, 10));
  const today = () => dates[day]!;
  const render = (s: State) => page({ id: s.id, title: s.title, status: s.status, acl: s.acl, last_verified: s.date }, s.body);
  const linkTo = (s: State, id: string) => posix.relative(posix.dirname(s.path), pages.get(id)!.path);
  const write = (s: State) => (s.body = s.says.map((p) => (p.to ? `${p.word} [see](${linkTo(s, p.to)}).` : `${p.word}.`)).join("\n\n") + "\n");
  /** By date, on a day it wasn't verified yet: a second one that day isn't told from the first (format spec). */
  const fresh = (s: State) => {
    if (s.date === today() || s.recorded === today()) day++;
    s.date = today();
  };
  const verify = (s: State) => (s.verified = { says: JSON.stringify(s.says), acl: s.acl });
  const commit = (changed: Iterable<State>) => k.put(today(), Object.fromEntries([...changed].map((s) => [s.path, render(s)])));
  const say = (s: State) => ({ word: `word${++words}`, ...(rnd(2) ? { to: pick([...pages.keys()]) } : {}) });

  for (let i = 0; i < 6; i++) pages.set(`p${i}`, { id: `p${i}`, path: `knowledge/${pick(["", "x/", "x/y/"])}p${i}.md`, title: "t", acl: "internal", status: "canonical", date: today(), says: [], body: "", verified: { says: "", acl: "" } });
  for (const s of pages.values()) {
    s.says = [say(s), say(s)];
    write(s);
    verify(s);
  }
  commit(pages.values());

  const log: string[] = [`seed ${seed}`];
  const steps: Record<string, (s: State) => void> = {
    edit(s) {
      if (rnd(2)) s.says.push(say(s));
      else s.says[rnd(s.says.length)] = say(s);
      write(s);
      commit([s]);
    },
    undo(s) {
      s.says = JSON.parse(s.verified.says) as State["says"];
      write(s);
      commit([s]);
    },
    retitle(s) {
      s.title = `t${rnd(100)}`;
      commit([s]);
    },
    date(s) {
      if (rnd(2)) (s.says.push(say(s)), write(s));
      fresh(s);
      verify(s);
      commit([s]);
    },
    record(s) {
      const at = commit([s]);
      k.record(s.id, s.path, at, { verified: (s.recorded = today()) });
      verify(s);
    },
    draft(s) {
      // Taken back, rewritten, and verified the same day.
      s.status = "draft";
      fresh(s);
      s.says.push(say(s));
      write(s);
      commit([s]);
      s.says[0] = say(s);
      write(s);
      s.status = "canonical";
      verify(s);
      commit([s]);
    },
    spell(s) {
      // A draft, or a file that's no page at all, for a while: its date is as it was when it's back.
      const draft = rnd(2) === 0;
      if (draft) s.status = "draft";
      const text = render(s);
      k.put(today(), { [s.path]: draft ? text : rnd(2) ? text.replace("status: canonical", "status: canonicl") : `<<<<<<< HEAD\n${text}` });
      if (rnd(2)) (s.says.push(say(s)), write(s));
      s.status = "canonical";
      commit([s]);
    },
    audience(s) {
      s.acl = pick(["internal", "platform", "security"]);
      commit([s]);
    },
    move(s) {
      const to = `knowledge/${pick(["", "x/", "x/y/", "z/"])}${s.id}${pick(["", "-b"])}.md`;
      if (to === s.path) return;
      const from = s.path;
      const moves = planMoves(from, to, []);
      const changed = new Set([s]);
      for (const o of pages.values()) {
        const r = rewriteLinks(o.body, o.path, o === s ? to : o.path, moves);
        if (!("body" in r)) throw new Error("the generator wrote a link a move can't rewrite");
        if (r.body !== o.body) changed.add(o);
        o.body = r.body;
      }
      k.remove(from);
      s.path = to;
      // Moved and changed in one commit, now and then.
      if (!rnd(4)) (s.says.push(say(s)), write(s));
      commit(changed);
    },
  };
  return {
    log,
    step() {
      day += rnd(3) === 0 ? 1 : 0;
      const name = pick(Object.keys(steps));
      const s = pick([...pages.values()]);
      log.push(`${today()} ${name} ${s.id}`);
      steps[name]!(s);
    },
    check() {
      const { repo, changed, untold } = k.result(NOW);
      const all = [...pages.values()];
      const told = (s: State) => s.verified.acl === "internal" || s.verified.acl === s.acl;
      expect(repo.pages.length).toBe(all.length);
      expect({ log, changed: [...changed].map((p) => p.id).sort(), untold: [...untold].map((p) => p.id).sort() }).toEqual({
        log,
        changed: all.filter((s) => told(s) && JSON.stringify(s.says) !== s.verified.says).map((s) => s.id).sort(),
        untold: all.filter((s) => !told(s)).map((s) => s.id).sort(),
      });
      return changed.size;
    },
  };
}

describe("random histories", () => {
  it(
    `${RUNS} from seed ${FIRST}: a page says it changed exactly where what it says isn't what was verified`,
    () => {
      let said = 0;
      for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
        const h = history(seed);
        for (let i = 0; i < 24; i++) {
          h.step();
          if (i % 8 === 7) said += h.check();
        }
        cleanups.splice(0).forEach((c) => c());
      }
      expect(said).toBeGreaterThan(0);
    },
    60_000 + RUNS * 60_000,
  );
});
