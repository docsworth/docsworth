// Vite plugins that leave the licenses of what a worker bundles beside those `build.license` leaves
// of the page's own bundle (Vite's covers no worker), in the same shape, for third-party-notices.mjs.
// A package's own THIRD_PARTY_NOTICES go with its license: Mermaid's name code it ported from d3.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The directory of the package that holds `file`: the nearest one whose package.json has a name and version. */
function packageOf(file) {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;
    const { name, version, license } = JSON.parse(readFileSync(manifest, "utf8"));
    if (name && version) return { dir, name, version, identifier: license };
  }
  return null;
}

/**
 * Two plugins: `worker`, for `worker.plugins`, collects each package from node_modules, and `page`,
 * for `plugins`, writes them to `fileName` as `{ name, version, identifier, text }[]`. A page's
 * workers are built first, and its own build empties the directory they'd have written to.
 */
export function workerLicenses(fileName) {
  const packages = new Map();
  return {
    worker: {
      name: "docsworth:worker-licenses",
      generateBundle(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          for (const id of chunk.moduleIds ?? []) {
            const file = id.replace(/[?#].*$/, "");
            if (id.startsWith("\0") || !/[\\/]node_modules[\\/]/.test(file)) continue;
            const p = packageOf(file);
            if (!p) this.error(`${file} is in no package, so its license can't be told`);
            if (packages.has(p.dir)) continue;
            const { dir, ...about } = p;
            const texts = readdirSync(dir).filter((f) => /^(?:licen[cs]e|copying|third[_-]party[_-]notices)(?:\.|$)/i.test(f)).sort();
            packages.set(dir, { ...about, text: texts.map((f) => readFileSync(join(dir, f), "utf8").trim()).join("\n\n") || undefined });
          }
        }
      },
    },
    page: {
      name: "docsworth:worker-licenses-page",
      generateBundle() {
        this.emitFile({ type: "asset", fileName, source: JSON.stringify([...packages.values()]) });
      },
    },
  };
}
