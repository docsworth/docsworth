// The edit screen, loaded only when someone edits: `@docsworth/ui/edit`, which the main entry
// doesn't re-export, so a bundler puts it in its own chunk.
export {
  applyInOrder,
  bodyChanged,
  type Change,
  EditRefused,
  editsFor,
  type EditsResult,
  matchedTwice,
  movedOn,
  NOTHING_CHANGED,
  PLACEHOLDER_CHANGED,
  PLACEHOLDER_CONTEXT,
  proposeChange,
  proposePage,
  type Proposal,
  RESTRICTED_PLACEHOLDER,
  type TextEdit,
  TOO_SHORT,
  UNANCHORED,
} from "./edits.js";
export { BEHIND, type EditedPage, EditPage, FIELDS_HINT, GONE, NO_ANSWER, NOT_CHOSEN, type PagePr, type PagePrs, UNPLACED } from "./components/edit.js";
export { type Details, DetailsForm, detailProblems, detailsOf, fieldChanges } from "./components/details.js";
export { type LoadEditor, MarkdownEditor } from "./components/editor.js";
export { LinkCheck, type LinkCheckAnswer } from "./components/link-check.js";
export { Preview } from "./components/preview.js";
export { applyFormat, type FormatOp } from "./format.js";
export { type LinkTarget, linkMarkdown, newPagePath, relativeLink } from "./page-links.js";
