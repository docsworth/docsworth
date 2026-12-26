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
export { ALREADY_HINT, CONFLICT_HINT, EditPage, FIELDS_HINT, type PagePr, type PagePrs, TWICE_HINT } from "./components/edit.js";
export { type Details, DetailsForm, detailProblems, detailsOf, fieldChanges } from "./components/details.js";
export { type LoadEditor, MarkdownEditor } from "./components/editor.js";
export { Preview } from "./components/preview.js";
export { applyFormat, type FormatOp } from "./format.js";
export { type LinkTarget, linkMarkdown, newPagePath, relativeLink } from "./page-links.js";
