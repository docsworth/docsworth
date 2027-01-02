import type { StillSaid } from "../types.js";
import { Link, type Navigate } from "./basics.js";
import { pageHref } from "./rail.js";

/**
 * The pages that still say a value the change just made replaced, each by its line. Two pages that give one limit
 * differently are both believed. The server compares words, so whether it's the same thing is for the person to see.
 */
export function AlsoSaid({ said, navigate }: { said: StillSaid; navigate: Navigate }) {
  const pages = said.also_said_in ?? [];
  const others = said.also_said_in_others ?? 0;
  if (!pages.length && !others) return null;
  const more = `${others} ${pages.length ? "more" : "other"} ${others === 1 ? "page" : "pages"}`;
  return (
    <div class="dw-note dw-also-said">
      {pages.length > 0 && (
        <>
          The old value is still on {pages.length === 1 ? "another page" : "other pages"}. Where it's the same thing, change it there too.
          <ul>
            {pages.map((p) => (
              <li key={p.id}>
                <Link href={pageHref(p.id)} navigate={navigate}>
                  {p.title}
                </Link>
                : <span class="dw-muted">{p.snippet}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {others > 0 && (pages.length ? `It's on ${more} too: search for it to see which.` : `The old value is still on ${more}: search for it to see which.`)}
    </div>
  );
}
