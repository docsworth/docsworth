import { parseDate } from "../../../../src/core/duration.js";
import { type Collection, type FieldDef, fieldLabel, type FieldValue, valueText } from "../../../../src/core/page-fields.js";
import { ILL } from "../fields.js";

// A page's values for its collection's fields: shown under its byline and in the collection's table, and as inputs in an
// edit's Details and in New page. A value is the page's text, so it's drawn as text and nothing else: never a link, an address or a style.

/** One value. `invalid`: it isn't what the field takes, so it's as it's written, and said to be. */
export function Value({ def, value, invalid }: { def: FieldDef; value: FieldValue | undefined; invalid: boolean }) {
  if (value === undefined) return null;
  if (invalid)
    return (
      <>
        {valueText(value)} <span class="dw-badge warn">{ILL[def.type]}</span>
      </>
    );
  if (def.type === "select" || Array.isArray(value))
    return (
      <span class="dw-tags">
        {(Array.isArray(value) ? value : [String(value)]).map((v, i) => (
          <span class="dw-tag" key={i}>
            {v}
          </span>
        ))}
      </span>
    );
  return <>{valueText(value)}</>;
}

/** What a page says of its collection's fields, in the collection's order; nothing where it says none. */
export function FieldList({ page }: { page: { collection?: Collection; fields?: Record<string, FieldValue>; invalid_fields?: string[] } }) {
  const said = page.collection?.fields.filter((def) => page.fields?.[def.name] !== undefined) ?? [];
  if (!said.length) return null;
  return (
    <dl class="dw-page-fields" aria-label="Fields">
      {said.map((def) => (
        <div key={def.name}>
          <dt>{fieldLabel(def.name)}</dt>
          <dd>
            <Value def={def} value={page.fields![def.name]} invalid={page.invalid_fields?.includes(def.name) ?? false} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Whether a date input can hold `text`: it shows nothing for what isn't a day there is, which would hide what's written. */
const isDay = (text: string) => text === "" || parseDate(text) !== null;

/** An input for each field of a collection, by its type. `value` and `onChange` are of the form's text (../fields.ts). `locked`: those that name a page the person can't see. `had`: what the page says of one that's left empty (`leftEmpty`). */
export function FieldInputs(props: { collection: Collection; value: (name: string) => string; onChange: (name: string, text: string) => void; locked?: readonly string[]; readOnly?: boolean; had?: (name: string) => string | undefined }) {
  const { collection, value, onChange, locked = [] } = props;
  return (
    <fieldset class="dw-collection-fields">
      <legend>
        Fields<span class="dw-muted"> · of the pages in {collection.folder}/</span>
      </legend>
      {collection.fields.map((def) => {
        const { name, type } = def;
        const text = value(name);
        const set = (e: { currentTarget: { value: string } }) => onChange(name, e.currentTarget.value);
        const held = props.readOnly || locked.includes(name);
        const had = text === "" ? props.had?.(name) : undefined;
        const common = { name: `fields.${name}`, value: text };
        // A choice there isn't is kept as it is until another's picked.
        const choices = type === "checkbox" ? [["true", "Yes"], ["false", "No"]] : (def.options ?? []).map((o) => [o, o]);
        return (
          <label key={name}>
            <span>
              {fieldLabel(name)}
              {type === "list" && <span class="dw-muted"> · one on each line</span>}
            </span>
            {type === "select" || type === "checkbox" ? (
              <select {...common} disabled={held} onChange={set}>
                <option value="">Not set</option>
                {choices.map(([v, label]) => (
                  <option value={v} key={v}>
                    {label}
                  </option>
                ))}
                {text !== "" && !choices.some(([v]) => v === text) && <option value={text}>{`${text} (${ILL[type]})`}</option>}
              </select>
            ) : type === "list" ? (
              <textarea {...common} rows={Math.min(6, Math.max(2, text.split("\n").length))} readOnly={held} spellcheck={false} onInput={set} />
            ) : type === "date" && isDay(text) ? (
              <input {...common} type="date" readOnly={held} onInput={set} />
            ) : (
              <input {...common} inputMode={type === "number" ? "decimal" : undefined} readOnly={held} autocomplete="off" onInput={set} />
            )}
            {had !== undefined && (
              <span class="dw-muted dw-field-had">
                The page has “{had}”, {ILL[type]} as it's written: give it again to put it right.
              </span>
            )}
            {locked.includes(name) && <span class="dw-muted">It names a page you can't see, so only its owners can change it.</span>}
          </label>
        );
      })}
    </fieldset>
  );
}
