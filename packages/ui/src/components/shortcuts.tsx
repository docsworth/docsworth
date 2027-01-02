import { useGuest } from "../guest.js";
import { useEffect, useState } from "preact/hooks";
import { pressed, SHORTCUT_GROUPS, SHORTCUTS, shortcutLabel } from "../shortcuts.js";
import { Dialog } from "./dialog.js";

/** Every shortcut there is, by where it works (../shortcuts.ts). */
export function ShortcutList() {
  // A guest has no editor.
  const guest = useGuest();
  return (
    <table class="dw-shortcuts">
      {SHORTCUT_GROUPS.filter((g) => !guest || !g.writes).map(({ where, names }) => (
        <tbody key={where}>
          <tr>
            <th scope="rowgroup" colSpan={2}>
              {where}
            </th>
          </tr>
          {names.map((name) => (
            <tr key={name}>
              <td>{SHORTCUTS[name].does}</td>
              <td>
                <kbd>{shortcutLabel(name)}</kbd>
              </td>
            </tr>
          ))}
        </tbody>
      ))}
    </table>
  );
}

/** `?`, anywhere but in a field: the list, over the app. */
export function ShortcutSheet() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!pressed("help", e)) return;
      e.preventDefault();
      setOpen(true);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
  if (!open) return null;
  return (
    <Dialog label="Keyboard shortcuts" onClosed={() => setOpen(false)}>
      <h2>Keyboard shortcuts</h2>
      <ShortcutList />
    </Dialog>
  );
}
