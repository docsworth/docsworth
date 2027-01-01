// The app's keyboard shortcuts, once: what handles one asks `pressed`, and the `?` sheet, Settings and
// each control's title write it from here, so what's listed is what works.

export interface Shortcut {
  /** As `KeyboardEvent.key` has it, a letter in lower case. */
  key: string;
  /** Cmd on a Mac, Ctrl elsewhere; "either" takes both everywhere. */
  mod?: true | "either";
  alt?: true;
  does: string;
}

export const SHORTCUTS = {
  help: { key: "?", does: "Show these shortcuts" },
  open: { key: "k", mod: true, does: "Open a page by its title or id" },
  words: { key: "m", mod: true, alt: true, does: "Comment on the words you've selected, or choose some" },
  send: { key: "Enter", mod: "either", does: "Send the comment you're writing" },
  bold: { key: "b", mod: true, does: "Bold" },
  italic: { key: "i", mod: true, does: "Italic" },
  code: { key: "e", mod: true, does: "Code" },
  link: { key: "k", mod: true, does: "Link" },
  find: { key: "f", mod: true, does: "Find and replace" },
  findNext: { key: "g", mod: true, does: "Go to the next place found" },
  save: { key: "s", mod: true, does: "Save, or see what's still needed" },
} as const satisfies Record<string, Shortcut>;
export type ShortcutName = keyof typeof SHORTCUTS;

/** Where each works, in the order the sheet has them. */
export const SHORTCUT_GROUPS: readonly { where: string; names: readonly ShortcutName[]; /** Only where a page is changed. */ writes?: true }[] = [
  { where: "Anywhere", names: ["open", "help"] },
  { where: "On a page", names: ["words", "send"] },
  { where: "In the editor", names: ["bold", "italic", "code", "link", "find", "findNext"], writes: true },
  { where: "Editing or writing a page", names: ["save"], writes: true },
];

export const MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

const LETTER = /^[a-z]$/;
const FIELD = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";
/** Whether `e` goes to something that takes typing. Along the composed path: the editor is in a shadow root, whose host is all `target` says out here. */
const typing = (e: KeyboardEvent) => e.composedPath().some((n) => n instanceof Element && n.matches(FIELD));

/**
 * Whether `e` is the shortcut `name`. Not while an input method composes, nor once something nearer took
 * the key, nor for a held key's repeats, nor behind an open dialog; and one with neither Cmd nor Ctrl not
 * while someone types. A letter's key is known by the letter, or by its place where what's typed there
 * isn't a Latin one: Russian's K key types "\u043b", and Option makes `m` another character. A Latin
 * layout's letter there is that letter's own (Dvorak's "t", and Cmd-T).
 */
export function pressed(name: ShortcutName, e: KeyboardEvent, mac = MAC): boolean {
  const { key, mod, alt }: Shortcut = SHORTCUTS[name];
  const typed = (e.key ?? "").toLowerCase();
  const letter = LETTER.test(key);
  if (typed !== key.toLowerCase() && !(letter && !LETTER.test(typed) && e.code === `Key${key.toUpperCase()}`)) return false;
  // Shift counts for a letter alone: it's how many layouts type a `?`.
  if (e.defaultPrevented || e.isComposing || e.repeat || (letter && e.shiftKey)) return false;
  // AltGr is Ctrl and Alt to Windows, and types.
  if (e.altKey !== Boolean(alt) || (alt && e.getModifierState?.("AltGraph"))) return false;
  const held = mod === "either" ? e.metaKey || e.ctrlKey : mod ? (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) : !e.metaKey && !e.ctrlKey;
  return held && (Boolean(mod) || !typing(e)) && !document.querySelector("dialog[open]");
}

const shown = (key: string) => (key.length === 1 ? key.toUpperCase() : key);

/** A shortcut as it's read: \u2318\u2325M on a Mac, else Ctrl+Alt+M. */
export function shortcutLabel(name: ShortcutName, mac = MAC): string {
  const { key, mod, alt }: Shortcut = SHORTCUTS[name];
  if (mac) return `${mod ? "\u2318" : ""}${alt ? "\u2325" : ""}${shown(key)}`;
  return [mod && "Ctrl", alt && "Alt", shown(key)].filter(Boolean).join("+");
}

/** The same for `aria-keyshortcuts`. */
export function shortcutAria(name: ShortcutName, mac = MAC): string {
  const { key, mod, alt }: Shortcut = SHORTCUTS[name];
  return [mod && (mac ? "Meta" : "Control"), alt && "Alt", shown(key)].filter(Boolean).join("+");
}

/** The same for CodeMirror's keymap. */
export const editorKey = (name: ShortcutName) => `Mod-${SHORTCUTS[name].key}`;
