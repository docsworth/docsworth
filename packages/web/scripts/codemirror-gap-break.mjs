// A fix to CodeMirror itself, made as the app is built, until it has one of its own.
//
// Where a browser puts several lines in by itself (for an input method, say, or a text expander), CodeMirror
// reads the page back from the DOM. There, one empty element stands for all the lines it hasn't drawn (its gap).
// It takes their text from the document, but left out the line break after them: the last of them and the first
// line drawn became one line, and Save wrote that to the file. Its 6.44.5, the newest when this was written, does so.
//
// It's mended where it's read, not by taking such text before the browser puts it in: an input method's can't be.
//
// If a build stops here, CodeMirror has changed. Take this out of vite.config.ts and run the tests named "takes
// several lines the browser puts in" (test/layout.e2e.test.ts): if they pass, this file can go.

const VIEW = /[\\/]@codemirror[\\/]view[\\/]dist[\\/]index\.js$/;

/** What DOMReader.readRange does with an element whose text is the document's, in two: the fix goes between them. */
const TEXT = `                if (fromTile != null) {
                    this.findPointInside(cur, fromTile.length);
                    for (let i = fromTile.iter(); !i.next().done;) {
                        if (i.lineBreak)
                            this.lineBreak();
                        else
                            this.append(i.value);
                    }
`;
const NEXT = `                }
                else if (isText(cur)) {
`;
const BREAK = `                    if (tile.breakAfter)
                        this.lineBreak();
`;

/** CodeMirror's view, reading the line break after what it hasn't drawn. Stops at any that isn't as it was, one with a fix of its own too. */
export function readGapBreak(code) {
  const parts = code.split(TEXT + NEXT);
  if (parts.length !== 2) throw new Error("@codemirror/view has changed where packages/web/scripts/codemirror-gap-break.mjs mends it: its first lines say what to do");
  return parts.join(TEXT + BREAK + NEXT);
}

/** Vite's plugin: mends it in a build. */
export function codemirrorGapBreak() {
  return {
    name: "docsworth:codemirror-gap-break",
    transform: (code, id) => (VIEW.test(id) ? { code: readGapBreak(code), map: null } : null),
  };
}
