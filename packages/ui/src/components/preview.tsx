import type { ComponentProps, Ref } from "preact";
import { useEffect, useRef } from "preact/hooks";
import type { Drawer, previewDiagrams } from "../diagrams.js";
import { DIAGRAMS } from "../highlight.js";
import { Prose } from "./pages.js";

/**
 * The Markdown being written, as the page view will show it. Its `mermaid` blocks are drawn once the
 * typing pauses, by what draws a page's, loaded once there is one; the source stands until then.
 */
export function Preview({ at, drawer, ...prose }: Omit<ComponentProps<typeof Prose>, "onRendered"> & { at?: Ref<HTMLElement>; /** For tests: what draws. */ drawer?: () => Drawer }) {
  const live = useRef(true);
  const diagrams = useRef<ReturnType<typeof previewDiagrams> | null>(null);
  const drawIn = (root: HTMLElement) => {
    if (diagrams.current) diagrams.current.rendered(root);
    else if (root.querySelector(DIAGRAMS))
      void import("../diagrams.js").then(
        (m) => {
          if (live.current) (diagrams.current ??= m.previewDiagrams(drawer)).rendered(root);
        },
        () => undefined, // they stay code
      );
  };
  useEffect(
    () => () => {
      live.current = false;
      diagrams.current?.stop();
    },
    [],
  );
  return (
    <section aria-label="Preview" class="dw-edit-preview" ref={at}>
      <Prose {...prose} onRendered={drawIn} />
    </section>
  );
}
