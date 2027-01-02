// Which lines of a page look like they hold a password, a key or a token. `docsworth import` lists
// them, since setup pages often hold some and git keeps what's committed for good. A person reads the
// list, so what's here is narrow: a value is taken for a secret by its own form, or by what it's called
// and a form that isn't a word, a placeholder or code. (`looksSecret`, in audit-log.ts, redacts, so it
// takes far more.) It can't find them all, and says so where it's shown. No value is ever given back.

export interface SecretLine {
  /** From 1, in the text given. */
  line: number;
  /** What it looks like: `a password`. Never the value. */
  what: string;
}

// Each starts where a run of its characters does, so a long run is read once.
const KNOWN: readonly [string, RegExp][] = [
  ["a private key", /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?!(?:\\n|\s){0,8}(?:[<…]|\.\.\.|xxx))/g],
  ["a GitHub token", /(?<!\w)(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{20,})/g],
  ["a GitLab token", /(?<![\w-])glpat-[\w-]{20,}/g],
  ["an AWS key", /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g],
  ["a Slack token or webhook", /(?<![\w-])(?:xox[abprs]-(?=[A-Za-z-]*\d{5})|xoxe(?:\.xox[bp])?-\d-|xapp-\d-)[A-Za-z0-9-]{20,}|hooks\.slack\.com\/services\/T\w+\/B\w+\/\w{20,}/g],
  ["an API key", /(?<![\w-])(?:sk-(?=[\w-]*\d)[\w-]{20,}|[rs]k_live_[A-Za-z0-9]{16,}|AIza[\w-]{35}(?![\w-])|npm_[A-Za-z0-9]{36}(?!\w))/g],
];
const JWT = /(?<![\w-])eyJ[\w-]{8,}\.([\w-]{8,})\.[\w-]{8,}/g;
const IN_URL = /:\/\/[^\s:/@]*:([^\s/;?#]{3,})@([\w.-]+)/g;

const PASSWORD = "pass ?words?|passwd|pwd|pass ?phrases?|pass ?codes?";
const KEY = "secrets?|tokens?|(?:api|access|secret|private|auth|account|encryption)[ _-]?keys?|credentials?|authorization";
// The name's end, then what parts it from the value: `password: x`, `"apiKey": "x"`, `**Password** = x`, `password => x`, `password is x`, a code
// span. The value ends at a quote, so that `"password":"","token":"x"` is read for both.
const NAMED = new RegExp(`(?:(${PASSWORD})|${KEY})[\`"'*_)\\]]{0,6}(?: {0,8}(?:(?:is ?)?[:=]{1,2}>?|is(?= ))| (?=\`))[\`"'*_]{0,6} {0,8}[\`"'*_]{0,6}(?:(?:bearer|basic|token) )?([^\\s|"'\`]+)`, "gi");
const HEADER = new RegExp(`(?:(${PASSWORD})|${KEY})$`, "i");

/** The lines of `text` that look like they hold a secret, each once. An expired token isn't one at `now`. */
export function secretLines(text: string, now: Date): SecretLine[] {
  const out: SecretLine[] = [];
  let columns: (string | null)[] = []; // what each column of the table we're in holds, by its header
  for (const [i, written] of text.split(/\r\n?|\n/).entries()) {
    const line = plain(written);
    const cells = /^\s*\|/.test(written) ? written.split(/(?<!\\)\|/).slice(1).map((c) => plain(c).trim()) : [];
    if (!cells.length) columns = [];
    else if (!columns.length) columns = cells.map(called);
    const what = known(line, now) ?? named(line, now) ?? inCells(cells, columns, now);
    if (what) out.push({ line: i + 1, what });
  }
  return out;
}

/** Without Markdown's escapes, and with every space and a cell's line break a plain space: `API\_KEY`, `\"token\"`, `admin<br>password: x`. */
const plain = (s: string) => s.replace(/\\(?=[^A-Za-z0-9\s])/g, "").replace(/<br ?\/?>|&nbsp;|\s/gi, " ");

function known(line: string, now: Date): string | null {
  for (const [what, re] of KNOWN) for (const m of line.matchAll(re)) if (!placeholder(m[0]) && !COUNTED.test(m[0])) return what;
  for (const m of line.matchAll(JWT)) if (!expired(m[1]!, now)) return "a login token";
  for (const m of line.matchAll(IN_URL)) if (!LOCAL.test(m[2]!) && !placeholder(m[1]!)) return "a password in an address";
  return null;
}
const LOCAL = /^(?:localhost|127\.|0\.0\.0\.0|example\.|.*\.example\b)/i;

/** What a header or a label names, if it's a secret. */
const called = (name: string): string | null => {
  const m = HEADER.exec(bare(name));
  return m && (m[1] ? "a password" : "a key or token");
};

function named(line: string, now: Date): string | null {
  for (const m of line.replace(LINK, unshared).matchAll(NAMED)) if (secretValue(m[2]!, m[1] !== undefined, now)) return m[1] ? "a password" : "a key or token";
  return null;
}
/** A web link without its `?pwd=` or `&token=`, which let in whoever it was shared with: a meeting's is on every page of minutes. An API's key stays. */
const unshared = (link: string) => link.replace(/[?&](?:amp;|#x26;|#38;)?([\w.-]*)=[^&\s]*/g, (param, name: string) => (/(?:api|access|secret|private)[_-]?key|secret/i.test(name) ? param : ""));
const LINK = /(?<![a-z])https?:\/\/[^\s"'`<>|]+/gi;

/** A row's cell under a secret's header, or right of one in a table that goes across. */
function inCells(cells: readonly string[], columns: readonly (string | null)[], now: Date): string | null {
  for (const [i, cell] of cells.entries())
    for (const what of [columns[i], i ? called(cells[i - 1]!) : null]) if (what && !/\s/.test(bare(cell)) && secretValue(cell, what === "a password", now)) return what;
  return null;
}

/** A value, or a name, without the quotes, marks, brackets and stops around it. */
const bare = (v: string) => v.replace(/^["'`*_([]{1,20}|["'`*_)\]},;:.]{1,20}$/g, "");

/** Whether what's called a secret has a secret's form: letters with digits or marks, and no word, placeholder or code. */
function secretValue(raw: string, password: boolean, now: Date): boolean {
  // `key=x;Endpoint=y` and `password=x&grant=y` are `x`. A password can have a `;` or an `&` of its own.
  const v = bare(raw.split(password ? /[&;](?=[\w.-]+=)/ : /[&;,]/)[0]!);
  if (/\.\.\.|…/.test(raw) || placeholder(v) || !/[A-Za-z]/.test(v)) return false;
  // `settings.token`, `TOKEN_2`, a mail address: where it is, or whom to ask, not what it is. A key with dots in it has longer parts.
  if (/^\w{1,20}(?:\.[A-Za-z_]\w{0,19})+!?$|^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|^[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}$/.test(v)) return false;
  // A file, a name in AWS, a query's parameter and a YAML tag.
  if (/^arn:|^[^/]*\/.*\.\w{1,5}$|^[@!][A-Za-z]+$/.test(v)) return false;
  if (password) return v.length >= 6 && /\d|[!@#$%^&*+=?]./.test(v) && !/:\/\/|[()[\]{}]|^[./~]/.test(v);
  return v.length >= 16 && /\d/.test(v) && /^[\w+/=:.~-]+$/.test(v) && !/:\/\/|^[./~]/.test(v) && !COUNTED.test(v) && !expired(v.split(".")[1] ?? "", now);
}

const placeholder = (v: string) =>
  /[<>{}…]|^\$|^%.*%$|\.\.\.|\*{3}|x{3}|(?:^|[-_])(?:your|my|some|the)[-_]|[-_](?:here|key|token)$|example|placeholder|change[-_]?me|redacted|^(?:pass(?:word|wd)?\d{0,3}|token|secret|1password|base64|sha-?\d{3}|argon2\w*)$/i.test(v);
/** What a made-up key is typed from. */
const COUNTED = /abcdef|12345678/i;

function expired(payload: string, now: Date): boolean {
  try {
    const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof exp === "number" && exp * 1000 < now.getTime();
  } catch {
    return false;
  }
}
