import { describe, expect, it } from "vitest";
import { RESTRICTED } from "../src/core/acl.js";
import { LIMITS, PageWords, replacedValues, stillSaid } from "../src/core/said-elsewhere.js";
import { bestInTurns } from "./helpers.js";

// The values an edit replaced, and the pages that still say the old one of the same thing.

const LIMIT = "Each merchant may send 100 requests per second, with a burst of 200. Over that the API answers `429`.";
const RAISED = LIMIT.replace("100", "250");
/** Pages about other things, so that a word some page has is rarer than one they all have. */
const OTHERS = [
  "Rotate the signing key every quarter, and tell the platform team before you do.",
  "The nightly backup copies the ledger to cold storage. Restore it with the restore script.",
  "Ask the on-call engineer to drain the queue, then restart one worker at a time.",
  "New engineers get a laptop on their first day. Their manager asks for access to the repositories.",
  "The invoice job runs on the first of the month and emails finance when it's done.",
  "Feature flags are read once a minute. Turn one off in the console to stop a bad release.",
  "A schema change needs a second pair of eyes, and a plan for going back.",
  "The mobile app reads its settings when it starts. A person has to close it to see a new one.",
];

/** What each of `pages` still says of what the edit replaced: [its place, the value, its line]. */
function said(before: string, after: string, pages: string[]) {
  return stillSaid(replacedValues(before, after), [new PageWords(new Map(pages.entries()))]).map((s) => [s.page, s.value, s.line]);
}
const values = (before: string, after: string) => replacedValues(before, after).map((r) => [r.from, r.to]);

describe("the values an edit replaced", () => {
  it.each([
    ["a number and its unit", LIMIT, RAISED, "100", "250"],
    ["one written with commas", "The bank takes 10,000 items a file.", "The bank takes 25,000 items a file.", "10000", "25000"],
    ["a unit against its number", "The proxy gives up after 30s.", "The proxy gives up after 60s.", "30", "60"],
    ["a price", "Each seat is $20 a month.", "Each seat is $25 a month.", "$20", "$25"],
    ["a setting", "MAX_BATCH=100", "MAX_BATCH=500", "100", "500"],
    ["a port", "Connect to port 5432 on the replica.", "Connect to port 6432 on the replica.", "5432", "6432"],
    ["a version", "Install the agent at v2.4.1 first.", "Install the agent at v2.5.0 first.", "v2.4.1", "v2.5.0"],
    ["a host", "Point it at db-1.internal.example.com and wait.", "Point it at db-2.internal.example.com and wait.", "db-1.internal.example.com", "db-2.internal.example.com"],
    ["a path", "The keys are in /etc/relay/keys on each host.", "The keys are in /srv/relay/keys on each host.", "/etc/relay/keys", "/srv/relay/keys"],
    ["an address", "Send mail to help@example.com for access.", "Send mail to access@example.com for access.", "help@example.com", "access@example.com"],
    ["a name with a number in it", "Replicas run in eu-west-1 only.", "Replicas run in eu-north-1 only.", "eu-west-1", "eu-north-1"],
    ["a table's cell", "| Plan | Seats |\n|---|---|\n| Team | 50 seats |", "| Plan | Seats |\n|---|---|\n| Team | 75 seats |", "50", "75"],
  ])("finds %s", (_what, before, after, from, to) => {
    expect(values(before, after)).toEqual([[from, to]]);
  });

  it.each([
    ["a day", "Agreed on 2026-10-01 by the team.", "Agreed on 2026-11-01 by the team."],
    ["a step's place", "See step 4 of the failover.", "See step 5 of the failover."],
    ["a list's number", "3. Restart the worker.", "4. Restart the worker."],
    ["where a link to another page leads", "Read [the guide](guides/limits-2024.md) first.", "Read [the guide](guides/limits-2025.md) first."],
    ["a row that's about something else now", "| Team | 50 seats | Billed yearly, with help by email |", "| Scale | 75 seats | Billed yearly, with help by email |"],
    ["a line that was written anew", "Ask for 40 seats.", "The office closes at 17:30 on Fridays."],
    ["a value put in or taken out", "Wait 30 seconds, then retry.", "Wait, then retry."],
    ["one the page still says of the same thing", `${LIMIT}\n\nIn short: 100 requests.`, `${RAISED}\n\nIn short: 100 requests.`],
  ])("passes over %s", (_what, before, after) => {
    expect(values(before, after)).toEqual([]);
  });
});

describe("the pages that still say one", () => {
  const SERVICE = "- Limit: 100 requests per second per merchant, with a burst of 200.";
  const RUNBOOK = "2. If a merchant is over the limit of 100 requests per second, confirm the limiter answers 429.";

  it("names each, the surest first, with the value and its line as they're written there", () => {
    expect(said(LIMIT, RAISED, [...OTHERS, RUNBOOK, `# Payments API\n\n${SERVICE}\n\nIt runs in two regions.`])).toEqual([
      [9, "100", SERVICE],
      [8, "100", RUNBOOK],
    ]);
  });

  it("finds a number however its thousands are written, and a unit however it's spelt", () => {
    const [plain, commas] = ["Split a file of more than 10000 items for the bank.", "Split a file of more than 10,000 items for the bank."];
    expect(said("The bank takes 10,000 items a file.", "The bank takes 25,000 items a file.", [...OTHERS, plain])).toEqual([[8, "10000", plain]]);
    expect(said("The bank takes 10000 items a file.", "The bank takes 25000 items a file.", [...OTHERS, commas])).toEqual([[8, "10,000", commas]]);
    expect(said("The proxy gives up on a merchant in 30s.", "The proxy gives up on a merchant in 60s.", [...OTHERS, "It's 30 seconds before the proxy closes the merchant's connection."])).toHaveLength(1);
  });

  it.each([
    ["the same number of something else", "The report lists 100 merchants, and takes a second to load."],
    ["the number with its unit, and nothing else in common", "Export at most 100 requests at a time from the audit log."],
    ["a line that says the new value too: it tells of the change", "The limit went from 100 requests per second per merchant to 250."],
    ["a line with a day in it: a record of that day", "2026-06-02: each merchant could send 100 requests per second, with a burst of 200."],
    ["another number", "Each merchant may send 1,100 requests per second, with a burst of 200."],
  ])("passes over %s", (_what, line) => {
    expect(said(LIMIT, RAISED, [...OTHERS, line])).toEqual([]);
  });

  it("says nothing of a value and words that many pages have", () => {
    const [before, after] = ["Keep the logs for 30 days.", "Keep the logs for 90 days."];
    expect(said(before, after, [...OTHERS, "The audit trail and its logs: 30 days."])).toHaveLength(1);
    expect(said(before, after, Array.from({ length: 30 }, (_, i) => `Team ${i} keeps its logs for 30 days.`))).toEqual([]);
  });

  it.each([
    ["10,000 rows", "20,000 rows"],
    ["30s", "60s"],
    ["90-day windows", "60-day windows"],
    ["0.85 of the limit", "0.95 of the limit"],
  ])("counts the pages that have a value however it's written: %s", (value, now) => {
    const [before, after] = [`The audit trail covers ${value}.`, `The audit trail covers ${now}.`];
    const other = `An audit covers ${value}.`;
    expect(said(before, after, [...OTHERS, other])).toHaveLength(1);
    const many = Array.from({ length: 40 }, (_, i) => `Team ${i} covers ${value}.`);
    expect(said(before, after, [...many, other])).toEqual([]);
  });

  it("doesn't count 85 as 0.85", () => {
    const many = Array.from({ length: 40 }, (_, i) => `Team ${String.fromCharCode(97 + (i % 26))} covers 85.`);
    const zeros = Array.from({ length: 60 }, () => "It covers 0 rows.");
    expect(said("The audit trail covers 0.85.", "The audit trail covers 0.95.", [...many, ...zeros, "An audit covers 0.85."])).toHaveLength(1);
  });

  it("takes more than a number and its unit, however rare the two are", () => {
    const many = Array.from({ length: 200 }, (_, i) => OTHERS[i % OTHERS.length]!);
    const [before, after] = ["The hall has room for 730 delegates.", "The hall has room for 810 delegates."];
    expect(said(before, after, [...many, "Print badges for 730 delegates."])).toEqual([]);
    expect(said(before, after, [...many, "Print badges for 730 delegates: the hall is full then."])).toHaveLength(1);
  });

  it("doesn't take the end of one possessive for that of another", () => {
    expect(said("The relay's 45 workers drain the outbox.", "The relay's 60 workers drain the outbox.", [...OTHERS, "The outbox's 45 oldest rows are the relay to drain first."])).toEqual([]);
  });

  it("takes a name with no word beside it in common", () => {
    expect(said("The outbox relay writes to db-1.internal.example.com.", "The outbox relay writes to db-2.internal.example.com.", [...OTHERS, "psql -h db-1.internal.example.com shows what the relay left in the outbox."])).toHaveLength(1);
  });

  it("counts the words of the value's own line, not of the rest of the page", () => {
    // Every page says "send" and "requests", so those two tell nothing.
    const pages = OTHERS.map((o) => `${o} Send your requests to the team.`);
    const [line, rest] = ["Send 100 requests", "per second for each merchant, in a burst."];
    expect(said(LIMIT, RAISED, [...pages, `${line} ${rest}`])).toHaveLength(1);
    expect(said(LIMIT, RAISED, [...pages, `${line}.\n\nWe count them ${rest}`])).toEqual([]);
  });

  it("takes the placeholder for no word of either page", () => {
    const [before, after] = [`Wait 45 minutes ${RESTRICTED}.`, `Wait 60 minutes ${RESTRICTED}.`];
    expect(said(before, after, [...OTHERS, `Lunch is 45 minutes ${RESTRICTED}.`])).toEqual([]);
  });
});

describe("the limits", () => {
  const [HOST, NEXT] = ["db-1.internal.example.com", "db-2.internal.example.com"];
  const [before, after] = [`Point the outbox relay at ${HOST} first.`, `Point the outbox relay at ${NEXT} first.`];
  const relay = `The outbox relay reads ${HOST} first.`;
  it("reads so much for one reader, a line with the value as twenty times its length, and past that says nothing", () => {
    const limit = LIMITS.text;
    LIMITS.text = 100_000;
    try {
      // Enough pages about nothing of it that ten which say it are few. Each of the ten is on eight words' lists:
      // the value's five, and three of those around it. None of the others is on one, or is read.
      const others = Array.from({ length: 400 }, (_, i) => `Ticket ${i + 2}: closed.`);
      const page = (cost: number) => `${relay}\n${"x".repeat(cost - 21 * relay.length - 1 - 8)}`;
      const ten = (last: number) => said(before, after, [...Array.from({ length: 9 }, () => page(10_000)), page(last), ...others]).length;
      expect(ten(10_000)).toBe(10);
      expect(ten(10_001)).toBe(0);
    } finally {
      LIMITS.text = limit;
    }
  });

  it("and says nothing where the words' lists alone are past it, of what it had found too", () => {
    const limit = LIMITS.text;
    try {
      // The limit's page is found and read first. Then the host's five words are each on 200 lists' pages.
      const look = () => said(`${LIMIT}\n\n${before}`, `${RAISED}\n\n${after}`, [LIMIT, ...Array.from({ length: 200 }, () => "db 1 internal example com")]).length;
      LIMITS.text = 21 * LIMIT.length + 1100;
      expect(look()).toBe(1);
      LIMITS.text = 21 * LIMIT.length + 900;
      expect(look()).toBe(0);
    } finally {
      LIMITS.text = limit;
    }
  });

  it("looks for so many values, the first ones", () => {
    const lines = (n: number, by: number) => Array.from({ length: n }, (_, i) => `Shard ${String.fromCharCode(97 + i)}x keeps ${1000 + i + by} rows.`).join("\n");
    expect(replacedValues(lines(LIMITS.values, 0), lines(LIMITS.values, 500))).toHaveLength(LIMITS.values);
    const past = replacedValues(lines(LIMITS.values + 1, 0), lines(LIMITS.values + 1, 500));
    expect(past.map((r) => r.from)).toEqual(Array.from({ length: LIMITS.values }, (_, i) => String(1000 + i)));
  });

  it("compares so many changed lines", () => {
    // Each line changed is one taken out and one put in.
    const page = (changed: number, word: string, line: string) => [line, ...Array.from({ length: changed - 1 }, (_, i) => `${word} ${i}`)].join("\n");
    const at = (changed: number) => values(page(changed, "old", before), page(changed, "new", after));
    expect(at(LIMITS.lines / 2)).toEqual([[HOST, NEXT]]);
    expect(at(LIMITS.lines / 2 + 1)).toEqual([]);
  });

  it("and so many changed words of a line", () => {
    const same = Array.from({ length: 2 * LIMITS.words }, (_, i) => `same${i}`).join(" ");
    const line = (changed: number, word: string, value: string) => `${same} ${value} ${Array.from({ length: changed - 1 }, (_, i) => `${word}${i}x`).join(" ")}`;
    const at = (changed: number) => values(line(changed, "old", HOST), line(changed, "new", NEXT));
    expect(at(LIMITS.words / 2)).toEqual([[HOST, NEXT]]);
    expect(at(LIMITS.words / 2 + 1)).toEqual([]);
  });

  it("matches old lines with new ones up to so much work", () => {
    // One line taken out of `length` characters with its end, and as many put in as make the most work at that length.
    const added = 800;
    const at = (length: number) => {
      const long = (value: string) => `Relay: ${value} ${"x".repeat(length - HOST.length - 9)}`;
      return values(`${long(HOST)}\nThe end.`, `${long(NEXT)}\n${Array.from({ length: added - 2 }, (_, i) => `new ${i}`).join("\n")}\nThe end.`);
    };
    expect(at(LIMITS.matching / added)).toEqual([[HOST, NEXT]]);
    expect(at(LIMITS.matching / added + 1)).toEqual([]);
  });

  it("reads a run of so many characters", () => {
    const path = (length: number, end: string) => `/srv/${"x".repeat(length - 6)}${end}`;
    const at = (length: number) => values(`Look in ${path(length, "a")} first.`, `Look in ${path(length, "b")} first.`);
    expect(at(LIMITS.run)).toEqual([[path(LIMITS.run, "a"), path(LIMITS.run, "b")]]);
    expect(at(LIMITS.run + 1)).toEqual([]);
  });
});

describe("text made to be slow", () => {
  const SIZE = 256 * 1024;
  const fill = (piece: string) => piece.repeat(Math.ceil(SIZE / piece.length)).slice(0, SIZE);
  const PROSE = fill(`${LIMIT}\n`);
  // Each is one line, or lines, that a pattern here could read again and again.
  it.each([
    ["dots", `${".".repeat(SIZE)}a`],
    ["single letters between dots", fill("a.")],
    ["slashes", fill("a/")],
    ["numbers between dots", fill("1.")],
    ["at signs", fill("a@")],
    ["dashes", fill("a-1-")],
    ["quote marks", fill("> ")],
    ["links with no end", fill("](")],
    ["one long line of prose", fill(`${LIMIT} `)],
    ["many short lines", fill("100 a\n")],
  ])("%s takes no longer than prose of the same size", (_what, hostile) => {
    const run = (text: string) => {
      const replaced = replacedValues(`${text}\n${LIMIT}\n100 z b`, `${text.replaceAll("100", "101").replaceAll("a", "b")}\n${RAISED}\n101 z b`);
      stillSaid([...replaced, ...replacedValues(LIMIT, RAISED)], [new PageWords(new Map([[0, text]]))]);
    };
    const [slow, prose] = bestInTurns(run, [hostile, PROSE]);
    expect(slow).toBeLessThan(Math.max(1500, 10 * prose));
  });
});
