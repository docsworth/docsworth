// What a phone needs to keep the web app on its home screen as an app: a manifest and icons.
//
// The manifest is always /app.json, since Chrome may stop updating an installed app whose manifest
// moves, and `serve` never lets it be kept. The icons are named by what's in them, as every built
// file is, so a new icon changes the manifest too. There's no service worker, and nothing here
// keeps a page: a phone reads what the server gives it now, or nothing.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DRAW = fileURLToPath(new URL("../../extension/scripts/icons.mjs", import.meta.url));

/** The icons' bytes, by size, as the extension's own script draws them. */
function draw(sizes) {
  const out = mkdtempSync(join(tmpdir(), "docsworth-home-icons-"));
  try {
    const r = spawnSync(process.execPath, [DRAW, "--home", out], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`the home screen's icons weren't drawn:\n${r.stdout}${r.stderr}`);
    return new Map(sizes.map((size) => [size, readFileSync(join(out, "icons", `home-${size}.png`))]));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** Vite's plugin: writes both into a build, and names them in its page. */
export function homeScreen() {
  const files = new Map();
  return {
    name: "docsworth-home-screen",
    apply: "build",
    buildStart() {
      for (const [size, source] of draw([180, 192, 512])) files.set(size, this.emitFile({ type: "asset", name: `home-${size}.png`, source }));
    },
    generateBundle() {
      for (const [size, ref] of files) files.set(size, `/${this.getFileName(ref)}`);
      const icon = (size) => ({ src: files.get(size), sizes: `${size}x${size}`, type: "image/png", purpose: "any maskable" });
      const manifest = {
        name: "Docsworth",
        short_name: "Docsworth",
        // The whole server, so moving to another of its repositories never leaves the app.
        id: "/",
        start_url: "/",
        scope: "/",
        display: "standalone",
        background_color: "#fbfbfa",
        theme_color: "#fbfbfa",
        icons: [icon(192), icon(512)],
      };
      this.emitFile({ type: "asset", fileName: "app.json", source: `${JSON.stringify(manifest, null, 2)}\n` });
    },
    transformIndexHtml: {
      order: "post",
      handler: () => [
        { tag: "link", attrs: { rel: "manifest", href: "/app.json" }, injectTo: "head" },
        { tag: "link", attrs: { rel: "apple-touch-icon", href: files.get(180) }, injectTo: "head" },
      ],
    },
  };
}
