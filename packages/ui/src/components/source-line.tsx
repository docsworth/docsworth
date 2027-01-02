import { useGuest } from "../guest.js";
import { namedIn, pathShown, sourceLine } from "../source-files.js";
import type { PageSources, UiReadResponse } from "../types.js";
import { Link, type Navigate } from "./basics.js";
import { shortLink } from "./truth.js";

/** Under a page's verified date: which files it describes, and whether that date's verification checked it against them. Nothing where that's not known yet, or it names none. */
export function SourceLine({ sources }: { sources: PageSources | null | undefined }) {
  const said = sourceLine(namedIn(sources));
  if (!said.length) return null;
  // One span: the byline sets its own parts apart, and these are one sentence.
  return (
    <div class="dw-byline dw-source-line">
      <span>{said.map((s, i) => (typeof s === "string" ? s : <code key={i}>{s.path}</code>))}</span>
    </div>
  );
}

/**
 * Where the page says its truth lives, before what it was checked against. Never guessed: one that doesn't say
 * says that. `sayHref`: where someone who can edit it goes to say it.
 */
export function TruthLine({ page, sources, sayHref, navigate }: { page: Pick<UiReadResponse, "source_of_truth" | "truth_redacted" | "truth_problem">; sources: PageSources | null | undefined; sayHref?: string | null; navigate: Navigate }) {
  const value = page.source_of_truth;
  const guest = useGuest();
  if (value === undefined) return null; // a server before 0.10.1
  // That it isn't stated is for whoever could state it.
  if (value === null && !page.truth_problem && guest !== false) return null;
  const files = namedIn(sources);
  const later = ", and Docsworth can't tell when that changes";
  const said =
    page.truth_problem ? (
      <>
        Its source of truth isn't valid: <code>docsworth lint</code> says why
      </>
    ) : value === null ? (
      <>
        Source of truth not stated
        {sayHref && (
          <>
            {" \u00B7 "}
            <Link href={sayHref} navigate={navigate}>
              Say where it lives
            </Link>
          </>
        )}
      </>
    ) : value === "page" ? (
      "This page is the original"
    ) : value === "code" ? (
      files.length === 1 ? (
        <>
          Follows <code>{pathShown(files[0]!)}</code>
        </>
      ) : (
        `Follows the ${files.length ? `${files.length} ` : ""}files it names`
      )
    ) : page.truth_redacted || !/^https?:\/\//i.test(value) || !URL.canParse(value) ? (
      `The truth is on a page you can't see${later}`
    ) : (
      <>
        The truth is at{" "}
        <a href={value} target="_blank" rel="noopener noreferrer" title={value}>
          {shortLink(value)}
        </a>
        {later}
      </>
    );
  return (
    <div class="dw-byline dw-truth-line">
      <span>{said}</span>
    </div>
  );
}
