import { type Collection, defOf, type FieldDef, fieldLabel, type FieldValue, valueOf } from "../../../src/core/page-fields.js";
import { RESTRICTED_PLACEHOLDER } from "./page-copy.js";

// A collection's fields as a form holds them: each a text, under a key of its own beside the page's other fields, so that
// what compares, joins and keeps a form does the same with these. A list's is an entry a line, so an entry may hold a comma.

export type FieldKey = `fields.${string}`;
export const keyOf = (name: string): FieldKey => `fields.${name}`;
export const isFieldKey = (key: string): key is FieldKey => key.startsWith("fields.");
export const nameOf = (key: FieldKey): string => key.slice("fields.".length);

/** A value as a form holds it. */
export const formText = (v: FieldValue | null | undefined): string => (v === null || v === undefined ? "" : Array.isArray(v) ? v.join("\n") : String(v));
/** What a page says of its collection's fields, as a form holds them: "" for one it says nothing of. */
export const formOf = (page: Said): Record<FieldKey, string> => Object.fromEntries((page.collection?.fields ?? []).map((def) => [keyOf(def.name), leftEmpty(page, def.name) === undefined ? textFor(def, page.fields?.[def.name]) : ""]));
/** What a page says of its collection's fields, as the server gives it. */
export type Said = { collection?: Collection; fields?: Record<string, FieldValue>; invalid_fields?: string[]; redacted_fields?: string[] };
/**
 * What the page says of the field `name` where that isn't what it takes, and would read as if it were as a form's text: `payments` where a
 * list goes, `[sev1]` for a choice. A form leaves it empty, so that giving it again is a change. Not one its reader can't change.
 */
export function leftEmpty(page: Said, name: string): string | undefined {
  const def = page.collection && defOf(page.collection, name);
  if (!def || !page.invalid_fields?.includes(name) || page.redacted_fields?.includes(name)) return undefined;
  const text = textFor(def, page.fields?.[name]);
  const r = read(def, text);
  return r && "value" in r ? text : undefined;
}
/** The same for the field `def`: a list in one that takes none is on one line, as its input is. */
const textFor = (def: FieldDef, v: FieldValue | undefined): string => (Array.isArray(v) && def.type !== "list" ? v.join(", ") : formText(v));

const read = (def: FieldDef, text: string) =>
  valueOf(def, def.type === "list" ? text.split("\n").map((l) => l.trim()).filter(Boolean) : text.trim());
/** A form's text as it's sent: the field's value, null for none, and what can't be one as it stands. */
export function asSent(def: FieldDef, text: string): FieldValue | null {
  const r = read(def, text);
  return r === null ? null : "value" in r ? r.value : text;
}
/** What a form says of the collection's fields, as a page would: `formOf` the other way. */
export const fieldsOf = (collection: Collection | undefined, form: Readonly<Partial<Record<FieldKey, string>>>): Record<string, FieldValue> =>
  Object.fromEntries((collection?.fields ?? []).flatMap((def) => ((v) => (v === null ? [] : [[def.name, v] as const]))(asSent(def, form[keyOf(def.name)] ?? ""))));
/** What the server would refuse of a form's text for a field, said before it's sent. */
export function fieldProblem(def: FieldDef, text: string): string | null {
  if (text.includes(RESTRICTED_PLACEHOLDER)) return `${fieldLabel(def.name)} can't hold ${RESTRICTED_PLACEHOLDER}, which stands in for a link you can't see.`;
  const r = read(def, text);
  return r && "problem" in r ? `${fieldLabel(def.name)} ${r.problem.replaceAll("`", "")}.` : null;
}

/** A change to a form's fields: each that differs from what was loaded, but one of `locked`, which its reader can't see whole. */
export function changedFields(collection: Collection | undefined, loaded: Readonly<Partial<Record<FieldKey, string>>>, now: Readonly<Partial<Record<FieldKey, string>>>, locked: readonly string[] = []): FieldDef[] {
  return (collection?.fields ?? []).filter(({ name }) => !locked.includes(name) && (now[keyOf(name)] ?? "").trim() !== (loaded[keyOf(name)] ?? "").trim());
}

/** A field's name as a person reads it, by its key in a form. */
export const labelFor = (key: FieldKey): string => fieldLabel(nameOf(key));
/** What's wrong with a value shown as it's written, in a word or two. */
export const ILL: Record<FieldDef["type"], string> = { text: "not one line of text", number: "not a number", date: "not a date", checkbox: "not true or false", select: "not an option", list: "not a list" };
export { defOf };
