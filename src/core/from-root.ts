// A path given from the repository's top, as `read` gives a page's, where one from the knowledge root is asked for.
// Pure, with no imports, so the web app reads a folder as draft_page does. It goes by the path alone, never by which pages
// are there: the same words are the same place for everyone, whatever each can see.

/** `given` from the knowledge root: one that begins with the root's own name is from the repository's top. */
export const fromRoot = (root: string, given: string): string => (`${given}/`.startsWith(`${root}/`) ? given.slice(root.length + 1) : given);

/** `under`, a path from the knowledge root, as it's to be given: from the repository's top where `fromRoot` would read it as from there. */
export const inFull = (root: string, under: string): string => (fromRoot(root, under) === under ? under : `${root}/${under}`);
