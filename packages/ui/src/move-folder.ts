// What the web app loads for a folder's page alone: the form that moves it, and what that shows first, when someone asks to;
// and a collection's table and board. A chunk of its own, so reading a page loads none of it. One for both: with a chunk for
// each, the build cuts the app's first script in three (packages/web/test/build.test.ts).
export { CollectionPages } from "./components/collection.js";
export { MoveFolderForm } from "./components/move-folder.js";
