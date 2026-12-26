import type { JSX, TargetedKeyboardEvent } from "preact";
import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";

// The people a comment's box suggests after an `@`: those whose comments the page is showing already (a
// folded thread's too, which it holds),
// so it asks no one who else there is, and says nothing the page doesn't. Any other login can be typed.
// It holds nothing of its own: who's listed is worked out from the text, the caret and those people
// each time it's drawn, and a pick is typed into the box, so undo and the kept draft are as for typing.

/** People listed at once. */
const MOST = 6;

/** The `@…` the caret is in or at the end of: where it starts, what of it is before the caret, and what's after that could be more of it. As core's mentions.ts reads one. */
function begun(text: string, caret: number): { from: number; caret: number; typed: string; rest: string } | null {
  const m = /(?<![\p{L}\p{M}\p{N}_/@])@([A-Za-z0-9_-]{0,100})$/u.exec(text.slice(Math.max(0, caret - 102), caret));
  if (!m) return null;
  return { from: caret - m[0].length, caret, typed: m[1]!.toLowerCase(), rest: /^[A-Za-z0-9_-]*/.exec(text.slice(caret))![0].toLowerCase() };
}

/** Types `added` over `from` to `to`, as the person would. */
function typeIn(box: HTMLTextAreaElement, from: number, to: number, added: string): void {
  box.focus();
  box.setSelectionRange(from, to);
  if (document.execCommand?.("insertText", false, added)) return;
  box.setRangeText(added, from, to, "end");
  box.dispatchEvent(new Event("input", { bubbles: true }));
}

export interface MentionBox {
  /** For the textarea: what's read to someone who can't see the list. */
  attrs: Record<string, string | undefined>;
  /** Something was typed: the list opens for nothing else. */
  onInput: () => void;
  onBlur: () => void;
  /** Whether the list took the key. */
  onKeyDown: (e: TargetedKeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** The list, to draw under the textarea; null where there's none. */
  list: JSX.Element | null;
}

/** `people`, by whom the page is showing last; `max`, the most characters the box holds; `off` while nothing may be typed. */
export function useMentionBox(box: { readonly current: HTMLTextAreaElement | null }, people: readonly string[], max: number, off: boolean): MentionBox {
  const id = useId();
  const [open, setOpen] = useState(false);
  // The person, not a place in the list: it may change under them as comments arrive.
  const [choice, setChoice] = useState<string | null>(null);
  const [, redraw] = useState(0);
  // Where the `@` is whose list they closed or picked from: typing on doesn't bring it back.
  const closed = useRef<number | null>(null);
  // The caret moves, by a key or the mouse: from the moment the list is drawn.
  useLayoutEffect(() => {
    if (!open) return;
    const moved = () => redraw((n) => n + 1);
    document.addEventListener("selectionchange", moved);
    return () => document.removeEventListener("selectionchange", moved);
  }, [open]);
  // Sent, or nothing may be typed: it doesn't come back with the text, and what's typed next is another's.
  if (off) {
    closed.current = null;
    if (open) setOpen(false);
  }
  const el = box.current;
  const at = open && el && el.selectionStart === el.selectionEnd ? begun(el.value, el.selectionStart) : null;
  const fits = (who: string) => el!.value.length - at!.typed.length + who.length + 1 <= max;
  const whole = (who: string) => Number(who.toLowerCase() === at!.typed);
  // One typed whole is first, so that Enter doesn't make it another's.
  const found = at ? people.filter((p) => p.toLowerCase().startsWith(at.typed) && fits(p)).sort((a, b) => whole(b) - whole(a)).slice(0, MOST) : [];
  // Nothing left to choose: it's typed.
  const shown = found.length === 1 && whole(found[0]!) ? [] : found;
  const chosen = Math.max(0, shown.indexOf(choice ?? ""));
  const close = () => {
    setOpen(false);
    setChoice(null);
  };
  const pick = (who: string) => {
    const { from, caret, typed, rest } = at!;
    close();
    closed.current = from; // it may begin another's
    // What's after the caret goes only where it's the rest of this very name; any other word stays. A space where, without one, it would name no one (mentions.ts), or them no longer.
    const to = caret + (who.toLowerCase() === typed + rest ? rest.length : 0);
    typeIn(el!, from, to, `@${who}${/^(?:$|[\p{L}\p{M}\p{N}_/@-]|\.[\p{L}\p{N}])/u.test(el!.value.slice(to)) ? " " : ""}`);
  };
  return {
    attrs: shown.length ? { "aria-autocomplete": "list", "aria-controls": id, "aria-activedescendant": `${id}-${chosen}` } : { "aria-autocomplete": "list" },
    onInput: () => {
      const now = box.current && begun(box.current.value, box.current.selectionStart);
      if (now?.from !== closed.current) closed.current = null;
      if (!open) setChoice(null); // that was for another
      setOpen(now !== null && closed.current === null);
    },
    onBlur: close,
    onKeyDown: (e) => {
      if (!shown.length || e.isComposing || e.keyCode === 229 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") setChoice(shown[(chosen + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length]!);
      else if (e.key === "Enter" || e.key === "Tab") pick(shown[chosen]!);
      else if (e.key === "Escape") {
        closed.current = at!.from;
        close();
      }
      else return false;
      e.preventDefault();
      e.stopPropagation();
      return true;
    },
    list: shown.length ? (
      <ul id={id} class="dw-mention-list" role="listbox" aria-label="People who commented here">
        {shown.map((who, i) => (
          <li
            key={who}
            id={`${id}-${i}`}
            role="option"
            aria-selected={i === chosen}
            // Before the box would lose the focus.
            onMouseDown={(e) => {
              e.preventDefault();
              if (e.button === 0) pick(who);
            }}
          >
            {who}
          </li>
        ))}
      </ul>
    ) : null,
  };
}
