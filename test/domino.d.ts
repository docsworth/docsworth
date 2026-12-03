// domino's own declarations name the module `domino` and need the DOM lib; the oracle
// only reads the text a document's body shows, and its elements' attributes.
declare module "@mixmark-io/domino" {
  interface Element {
    tagName: string;
    textContent: string | null;
    getAttribute(name: string): string | null;
    remove(): void;
  }
  export function createDocument(html?: string): { body: { textContent: string | null }; querySelectorAll(selector: string): ArrayLike<Element> };
}
