// No imports: the edit screen keeps a page by this (drafts.ts), and the editor makes one change of two texts.

/** One text as its difference from another: how much they share at each end, and what this one has between. */
export interface Apart {
  head: number;
  tail: number;
  text: string;
}
export function apart(text: string, from: string): Apart {
  const most = Math.min(text.length, from.length);
  let head = 0;
  while (head < most && text[head] === from[head]) head++;
  let tail = 0;
  while (tail < most - head && text[text.length - 1 - tail] === from[from.length - 1 - tail]) tail++;
  return { head, tail, text: text.slice(head, text.length - tail) };
}
/** The text `apart` took apart, given the other. */
export const together = ({ head, tail, text }: Apart, from: string) => from.slice(0, head) + text + from.slice(from.length - tail);
