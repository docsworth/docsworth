// What a guest is called: someone a team server's admin lets in by name, with no GitHub account
// (team/people.ts keeps them; `Identity.guest` is one calling).

/** A guest's own id, which stays theirs when they're renewed, and is never another's. */
export const GUEST_ID = /^[0-9a-f]{16}$/;
/**
 * A guest's name: letters, digits, spaces and `. , ' -`. So nothing that doesn't show (some letters don't) or turns text round, and nothing
 * that passes for a login (`@`) or for the `(guest)` that every name here is shown with.
 */
export const GUEST_NAME = /^(?!.*\p{Default_Ignorable_Code_Point})[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}.,'\u2019-]| (?! )){0,59}$/u;
/** `name` as it's kept: one form of each accent, no space around it, one between words. */
export const guestName = (name: string): string => name.normalize("NFC").trim().replace(/ {2,}/g, " ");
/** A guest as anyone is shown them. */
export const guestLabel = (name: string): string => `${name} (guest)`;
/** How long a guest is let in for, in days, and the most. */
export const GUEST_DAYS = 90;
export const GUEST_DAYS_MAX = 365;
