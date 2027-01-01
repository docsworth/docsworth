import type { RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { pressed } from "../shortcuts.js";

/**
 * The line beside Save on a screen of its own: `line` says why Save can't be used, or that it can. And Cmd-S
 * (Ctrl-S elsewhere) there: what Save does (`save`), or else, where that's null, the line put in again as an
 * alert, so it's read out at each press, until it says something else. `unmet` is told of such a press.
 *
 * The key works anywhere on a screen the form may be long gone from, so the line is brought into view at such a
 * press, and the form's end once there's something new in it that came of a save (`came`: a refusal, or its result).
 * `press` is given what the key does, for a button that does the same.
 */
export function SaveLine({ id, line, save, unmet, came, press }: { id: string; line: string; save: (() => void) | null; unmet?: () => void; came: unknown; press?: RefObject<() => void> }) {
  const [asked, setAsked] = useState<{ times: number; line?: string }>({ times: 0 });
  const at = useRef<HTMLParagraphElement>(null);
  const onSaveKey = useRef(() => {});
  onSaveKey.current = () => {
    if (save) return save();
    setAsked(({ times }) => ({ times: times + 1, line }));
    unmet?.();
  };
  if (press) press.current = () => onSaveKey.current();
  useEffect(() => {
    if (asked.times) at.current?.scrollIntoView({ block: "nearest" });
  }, [asked.times]);
  // Said again later, it's no answer to that press.
  useEffect(() => setAsked((a) => (a.line === line ? a : { times: a.times })), [line]);
  useEffect(() => {
    if (!came) return;
    const last = () => at.current?.closest("form")?.lastElementChild;
    last()?.scrollIntoView({ block: "nearest" });
    // Again if that pushed it out: the editor, once it has measured what it draws there, can be a line taller than it took itself for.
    const again = () => {
      const end = last();
      if (end && end.getBoundingClientRect().bottom > innerHeight) end.scrollIntoView({ block: "nearest" });
    };
    let frame = requestAnimationFrame(() => (frame = requestAnimationFrame(again)));
    return () => cancelAnimationFrame(frame);
  }, [came]);
  useEffect(() => {
    let held = false;
    const onKey = (e: KeyboardEvent) => {
      // A held key's repeats are no shortcut, but the browser would open its own Save on them.
      if (!(e.repeat && held)) {
        // Quick open is a modal, but no <dialog>, which `pressed` looks for.
        held = pressed("save", e) && !document.querySelector("[aria-modal=true]");
        if (!held) return;
        onSaveKey.current();
      }
      e.preventDefault();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
  const now = asked.line === line;
  return (
    <p key={asked.times} ref={at} id={id} class={`dw-hint${now ? " dw-asked" : ""}`} role={now ? "alert" : undefined}>
      {line}
    </p>
  );
}
