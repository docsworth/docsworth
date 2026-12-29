import preact from "@preact/preset-vite";
import { defineConfig } from "vite";
import { workerLicenses } from "../ui/scripts/worker-licenses.mjs";
import { codemirrorGapBreak } from "./scripts/codemirror-gap-break.mjs";
import { homeScreen } from "./scripts/home-screen.mjs";

// Built into packages/web/dist, which the CLI's build copies to dist/web for `docsworth serve`.
// No source maps or external assets: the server's CSP allows only its own origin.
// `license` leaves the bundled packages' licenses in dist/.vite, which the build script turns
// into dist/THIRD-PARTY-NOTICES.txt (packages/ui/scripts/third-party-notices.mjs). A worker's (the
// one that draws diagrams) aren't in Vite's, so two plugins leave them beside it.
const licenses = workerLicenses(".vite/license-worker.json");
export default defineConfig({
  plugins: [preact(), codemirrorGapBreak(), homeScreen(), licenses.page],
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false, assetsInlineLimit: 0, license: { fileName: ".vite/license.json" } },
  worker: { format: "es", plugins: () => [licenses.worker] },
});
