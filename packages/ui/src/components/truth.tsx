import type { Ref } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { truthProblem } from "../../../../src/core/source-rules.js";

// Where a page's truth lives (`source_of_truth`): the question in New page and in an edit's Details. Held
// by the forms as one string, as their other fields are: "" where it isn't said, `page`, `code`, or a link.

/** The answer is a link, and none is given yet. The field shows it as empty: a link pasted there is the whole of it. */
const LINK_START = "https://";
/** What's typed in the field as the form holds it: never one of the other answers. */
const linkOf = (typed: string) => (typed === "" || typed === "page" || typed === "code" ? `${LINK_START}${typed}` : typed);

type Choice = "" | "page" | "code" | "link";
const choiceOf = (value: string): Choice => (value === "" || value === "page" || value === "code" ? value : "link");

const ANSWERS: [Choice, string][] = [
  ["", "Not stated"],
  ["page", "This page is the original"],
  ["code", "The files it describes"],
  ["link", "Somewhere else, at a link"],
];
/** What each answer means for whoever reads the page, and its agents. */
const MEANS: Record<Choice, string> = {
  "": "What to go by when two disagree.",
  page: "Agents go by this page where something else disagrees.",
  code: "Agents go by the files where this page disagrees. Name them below.",
  link: "An email or a chat is where a decision came from: the page is then the original. Everyone who can read the page sees the link, and Docsworth never opens it.",
};

/** A link's server and the start of its path: where it goes, in a few words. One that can't be read is as it is. */
export const shortLink = (link: string): string => {
  if (!URL.canParse(link)) return link;
  const { host, pathname, search } = new URL(link);
  const rest = `${pathname}${search}`;
  return `${host}${rest === "/" ? "" : rest.length > 40 ? `${rest.slice(0, 40)}\u2026` : rest}`;
};

/** An answer in words, for a list of a page's facts; a link as it is. */
export const truthWords = (value: string): string => (choiceOf(value) === "link" ? value : ANSWERS.find(([v]) => v === value)![1]);

/** The same within a sentence: a link keeps its letters, which are part of where it goes. */
export const truthFact = (value: string): string => (choiceOf(value) === "link" ? value : truthWords(value).toLowerCase());

/** What's wrong with an answer about to be sent, for the person; null where nothing is. */
export function truthNeeds(value: string): string | null {
  const v = value.trim();
  if (!v || !truthProblem(v)) return null;
  if (v === LINK_START) return "Paste the link where its truth is kept up to date.";
  return truthProblem(v)!.startsWith("is a link with") ? "The link holds a user name or password, which everyone who can read the page would see: take it out." : "Where its truth lives needs an http or https link.";
}
/** `code` on a page that names nothing to follow. */
export const NAME_THE_FILE = "Name the file this page follows, or give another answer to where its truth lives.";

export function TruthQuestion(props: {
  value: string;
  onChange: (value: string) => void;
  /** Whether the page names files, or can: otherwise it can't follow any. */
  code: boolean;
  /** The reader saw it hidden: it names a page they can't see, and can't be changed here. */
  locked?: boolean;
  field?: Ref<HTMLSelectElement>;
}) {
  const choice = choiceOf(props.value);
  const link = useRef<HTMLInputElement>(null);
  // The field for the link comes with the answer, and is what's wanted next.
  const chose = useRef(false);
  useEffect(() => {
    if (chose.current && choice === "link") link.current?.focus();
    chose.current = false;
  }, [choice]);
  return (
    <div class="dw-field dw-truth">
      <label for="dw-truth">
        <span>Where its truth lives</span>
      </label>
      <select
        id="dw-truth"
        ref={props.field}
        aria-describedby="dw-truth-hint"
        disabled={props.locked}
        value={choice}
        onChange={(e) => {
          const next = e.currentTarget.value as Choice;
          chose.current = true;
          props.onChange(next === "link" ? LINK_START : next);
        }}
      >
        {ANSWERS.filter(([v]) => v !== "code" || props.code || choice === "code").map(([v, words]) => (
          <option value={v} key={v}>
            {words}
          </option>
        ))}
      </select>
      {choice === "link" && !props.locked && (
        <input ref={link} type="url" name="source_of_truth" aria-label="The link where its truth is kept up to date" placeholder={LINK_START} autocomplete="off" spellcheck={false} value={props.value === LINK_START ? "" : props.value} onInput={(e) => props.onChange(linkOf(e.currentTarget.value))} />
      )}
      <p id="dw-truth-hint" class="dw-hint">
        {props.locked ? "It's a page you can't see, so only its owners can change this." : MEANS[choice]}
      </p>
    </div>
  );
}
