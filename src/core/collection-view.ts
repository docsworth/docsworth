import { choicesOf, type Collection, defOf, sortable } from "./page-fields.js";

// One view of a collection, a table or a board, and how an address holds it. Apart from page-fields.ts, so that the web
// app loads it with what draws one, and not before.

export interface Sort {
  /** A field's name, or one of COLUMNS. */
  by: string;
  down: boolean;
}
/** How a collection is shown: as a board of a field's options or, with none, a table; in which order; and only the pages where each of `where`'s fields is as it says. */
export interface View {
  group: string | null;
  sort: Sort;
  where: Readonly<Record<string, string>>;
}

/** The view a collection opens in, as its config says. */
export function openingView(c: Pick<Collection, "fields" | "sort" | "group">): View {
  const down = c.sort?.startsWith("-") ?? false;
  return { group: c.group ?? null, sort: { by: c.sort?.slice(down ? 1 : 0) ?? "title", down }, where: {} };
}

/** Each of `choices` in the letters an address holds, no two alike: its letters and digits, and a number where that's another's. */
function keysOf(choices: readonly string[]): string[] {
  const taken = new Set<string>();
  return choices.map((choice) => {
    const tidy = (s: string) => s.replace(/^-+|-+$/g, "");
    const plain = tidy(tidy(choice.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")).slice(0, 40)) || "option";
    let key = plain;
    for (let n = 2; taken.has(key); n++) key = `${plain}-${n}`;
    taken.add(key);
    return key;
  });
}

const VIEW = "view";
/**
 * `view` as an address holds it after its `#`, or "" where that's how the collection opens. Only names the config declares and
 * the keys of its options are in it, all in the letters of a heading's id (`hashFor`), so it can hold nothing anyone typed.
 */
export function viewText(c: Pick<Collection, "fields" | "sort" | "group">, view: View): string {
  const opening = openingView(c);
  const parts = [
    ...(view.group === opening.group ? [] : [view.group === null ? "table" : `board-${view.group}`]),
    ...(view.sort.by === opening.sort.by && view.sort.down === opening.sort.down ? [] : [`${view.sort.down ? "down" : "up"}-${view.sort.by}`]),
    ...c.fields.flatMap((def) => {
      const at = Object.hasOwn(view.where, def.name) ? choicesOf(def).indexOf(view.where[def.name]!) : -1;
      return at < 0 ? [] : [`is-${def.name}`, keysOf(choicesOf(def))[at]!];
    }),
  ];
  return parts.length ? [VIEW, ...parts].join("--") : "";
}

/** The view `text` names. A part that names nothing the collection has is passed over: an address outlives the config, and what isn't told of is as what isn't there. */
export function viewOf(c: Pick<Collection, "fields" | "sort" | "group">, text: string): View {
  const view = openingView(c);
  const [head, ...parts] = text.split("--");
  if (head !== VIEW) return view;
  const where: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const [, verb, name] = /^(table|board|up|down|is)(?:-(.+))?$/.exec(parts[i]!) ?? [];
    if (verb === "table" && name === undefined) view.group = null;
    if (name === undefined) continue;
    if (verb === "board" && defOf(c, name)?.type === "select") view.group = name;
    if ((verb === "up" || verb === "down") && sortable(c, name)) view.sort = { by: name, down: verb === "down" };
    if (verb === "is") {
      const def = defOf(c, name);
      const at = def ? keysOf(choicesOf(def)).indexOf(parts[++i] ?? "") : (i++, -1);
      if (def && at >= 0) where[name] = choicesOf(def)[at]!;
    }
  }
  return { ...view, where };
}
