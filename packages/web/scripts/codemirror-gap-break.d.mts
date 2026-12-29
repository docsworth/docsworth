import type { Plugin } from "vite";

/** Has CodeMirror read the line break after the lines it hasn't drawn, when it reads the page back from the browser. */
export function codemirrorGapBreak(): Plugin;
/** The same, on its source. Throws where that isn't as it was. */
export function readGapBreak(code: string): string;
