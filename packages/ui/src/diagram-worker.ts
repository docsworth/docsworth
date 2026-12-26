import mermaid from "mermaid";

// Draws Mermaid diagrams for the page view (./diagrams.ts), in a worker of the app's own origin: no
// document, no storage and so no token. It's given a diagram's source and gives back an SVG, as text.
//
// WebKit runs this file twice in the one worker. Built, it holds what Mermaid's chunks share, so the
// first of them to load imports it, and there that's another module than the worker's own script. So
// it says it's ready once more, in the middle of the first drawing, and `onmessage` is set again. Each
// source still gets one answer, from the handler that was set when it came; but two asked for at once
// could be answered in either order, so ./diagrams.ts asks for one at a time.

interface Scope {
  onmessage: ((e: MessageEvent<string>) => void) | null;
  postMessage(answer: { ready: true } | { svg: string } | { error: string }): void;
}
const scope = self as unknown as Scope;

scope.onmessage = async ({ data }) => {
  try {
    scope.postMessage({ svg: (await mermaid.render("d", data)).svg });
  } catch (e) {
    scope.postMessage({ error: String(e) });
  }
};
scope.postMessage({ ready: true });
