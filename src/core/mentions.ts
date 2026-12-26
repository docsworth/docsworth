import { Node } from "commonmark";
import { parseGfm } from "./gfm.js";
import { custom } from "./gfm-blocks.js";

// Who a comment names: `@login` in its text, where GitHub would read one. Read off the tree the web
// app draws, so what's marked there and who's told are the same. Only text: no login is looked up,
// here or anywhere, so nothing says whether there is such a person.

/**
 * `@` and a login (as `GITHUB_LOGIN`, identity.ts), as a word of its own: not an address
 * (`sam@example.com`), a path (`@types/node`, `@org/team`) or a host (`@bob.dev`). The login is taken
 * whole, so what follows it can't be more of one.
 */
const MENTION = /(?<![\p{L}\p{M}\p{N}_/@])@([A-Za-z0-9][A-Za-z0-9_-]{0,99})(?![\p{L}\p{M}\p{N}_/@-]|\.[\p{L}\p{N}])/gu;

/** The mark a mention is drawn with. */
const MARK = '<span class="dw-mention">';

/** Runs of text in `doc`, each the text nodes side by side: the parser splits one at every character that could have meant something. Not a link's, whose text is where it goes; code and HTML aren't text. */
function* runs(doc: Node): Generator<Node[]> {
  const starts: Node[] = [];
  const walker = doc.walker();
  let links = 0;
  for (let e = walker.next(); e; e = walker.next()) {
    if (e.node.type === "link" || e.node.type === "image") links += e.entering ? 1 : -1;
    else if (!links && e.node.type === "text" && e.node.prev?.type !== "text") starts.push(e.node);
  }
  for (const start of starts) {
    const run: Node[] = [];
    for (let n: Node | null = start; n?.type === "text"; n = n.next) run.push(n);
    yield run;
  }
}

const textOf = (run: readonly Node[]) => run.map((n) => n.literal ?? "").join("");

/** The logins `text`, a comment's markdown, names, in lowercase: GitHub's have no case. */
export function mentionsIn(text: string): Set<string> {
  const names = new Set<string>();
  if (!/@|&/.test(text)) return names; // or an entity for one
  for (const run of runs(parseGfm(text))) for (const m of textOf(run).matchAll(MENTION)) names.add(m[1]!.toLowerCase());
  return names;
}

/** Marks each mention in `doc`, a comment as parsed, to be drawn apart. */
export function markMentions(doc: Node): Node {
  for (const run of runs(doc)) {
    const text = textOf(run);
    const found = [...text.matchAll(MENTION)];
    if (!found.length) continue;
    const put = (literal: string, mark = false) => {
      if (!literal) return;
      const node = new Node("text");
      node.literal = literal;
      const span = mark ? custom("custom_inline", MARK, "</span>") : node;
      if (mark) span.appendChild(node);
      run[0]!.insertBefore(span);
    };
    let at = 0;
    for (const m of found) {
      put(text.slice(at, m.index));
      put(m[0], true);
      at = m.index + m[0].length;
    }
    put(text.slice(at));
    for (const n of run) n.unlink();
  }
  return doc;
}
