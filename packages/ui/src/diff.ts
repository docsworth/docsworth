// What the web app loads the first time someone opens a page's history: a change as a diff, an old
// version, and any two compared. A chunk of its own, so reading a page loads none of it.
export { diffBody } from "../../../src/core/line-diff.js";
export { ChangeView, SourceChangeView } from "./components/diff.js";
export { CompareView, VersionView } from "./components/versions.js";
