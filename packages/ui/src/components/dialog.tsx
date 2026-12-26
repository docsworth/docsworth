import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";

/**
 * A box over the app, open while it's mounted: the browser's own modal dialog, so Escape closes it, the
 * focus stays in it and goes back after to what had it. `onClosed` takes it away, once it has closed: one
 * taken away while it's open leaves the focus nowhere.
 */
export function Dialog({ label, onClosed, children, ...props }: { label: string; class?: string; onClosed: () => void; children: ComponentChildren }) {
  const box = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => box.current?.showModal(), []);
  return (
    // What's drawn fills it, so a press on the box itself is one outside.
    <dialog ref={box} class={`dw-dialog ${props.class ?? ""}`} aria-label={label} onClose={onClosed} onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}>
      <div class="dw-dialog-in">
        {children}
        <button type="button" class="dw-dialog-close secondary" aria-label="Close" onClick={() => box.current?.close()} />
      </div>
    </dialog>
  );
}
