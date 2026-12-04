import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

// Built into packages/web/dist, which the CLI's build copies to dist/web for `docsworth serve`.
// No source maps or external assets: the server's CSP allows only its own origin.
// `license` leaves the bundled packages' licenses in dist/.vite, which the build script turns
// into dist/THIRD-PARTY-NOTICES.txt (packages/ui/scripts/third-party-notices.mjs).
export default defineConfig({
  plugins: [preact()],
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false, assetsInlineLimit: 0, license: { fileName: ".vite/license.json" } },
});
