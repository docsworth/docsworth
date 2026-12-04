// Writes <dist>/THIRD-PARTY-NOTICES.txt: the license of every package bundled into the files in
// <dist>, from the data Vite's `build.license` option leaves in <dist>/.vite, one JSON per build
// (`.vite/license*.json`). Vite takes the packages from Rolldown's module list, so a package
// that only a lazy chunk loads is listed, and one the bundle tree-shook away is not. The data
// is removed once the notices are written, so none of it ships. Vite and Rolldown's own small
// runtime helpers (the `\0` modules) aren't packages and aren't listed: Vite leaves them out.
//
//   node packages/ui/scripts/third-party-notices.mjs <dist>
//
// Code copied into the bundles from another project, rather than imported from a package, isn't
// in Vite's data: it's listed below (`COPIED`), and added when a file in <dist> holds its marker,
// a string only that code writes.
//
// It refuses (exit 1) a bundled package that declares no license or ships no license file, and
// a <dist> that already holds the notices: a copy from public/ would be overwritten.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FILE = "THIRD-PARTY-NOTICES.txt";
const RULE = "=".repeat(80);
// Apache-2.0 asks for a copy of the License itself with the code. A package under it (by its
// declared license or its text) that ships only the short header gets the full text from this
// repository's LICENSE, which is that license.
const APACHE_TERMS = "TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION";

const MIT_FACEBOOK = `MIT License

Copyright (c) Facebook, Inc. and its affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

// Octicons' LICENSE as @primer/octicons 9.6.0 ships it (primer/octicons at tag v9.6.0).
const MIT_GITHUB = `MIT License

Copyright (c) 2020 GitHub Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/** Code copied in from another project: its notice, and the marker that shows it's bundled. */
const COPIED = [
  {
    name: "docusaurus",
    version: "3.10.2",
    identifier: "MIT",
    marker: "dw-admonition-heading",
    text: `The page view's admonition boxes are ported from Docusaurus: the types, titles, markup and styles of its admonitions (@docusaurus/theme-classic and @docusaurus/mdx-loader), with the measurements of Infima's alert, which is also MIT-licensed by Facebook. So are its heading ids and their hash links: how a heading's id is made (@docusaurus/mdx-loader's headings plugin, and @docusaurus/utils' reading of an explicit {#id}), and the hash link's markup and styles (@docusaurus/theme-classic's Heading).\n\n${MIT_FACEBOOK}`,
  },
  {
    // Docusaurus's admonition icons are GitHub's: it took them from remark-admonitions, whose
    // README says so. Only theme.css's icon rules write this custom property.
    name: "@primer/octicons",
    version: "9.6.0",
    identifier: "MIT",
    marker: "--dw-admonition-icon",
    text: `The page view's admonition icons are GitHub's Octicons, as Docusaurus draws them: info (for a note), light-bulb (tip), issue-opened (info), alert (warning) and flame (danger). Their paths are those of @primer/octicons 9.6.0, the last release that draws them so.\n\n${MIT_GITHUB}`,
  },
];

function fail(message) {
  console.error(`third-party-notices: ${message}`);
  process.exit(1);
}

const dist = process.argv[2];
if (!dist) fail("usage: node third-party-notices.mjs <dist>");
const data = join(dist, ".vite");
const out = join(dist, FILE);
const inputs = existsSync(data) ? readdirSync(data).filter((f) => /^license.*\.json$/.test(f)) : [];
if (inputs.length === 0) fail(`no license data in ${data}: set build.license to { fileName: ".vite/license-<build>.json" } in each Vite config`);
if (existsSync(out)) fail(`${out} exists before this script wrote it (copied from public/?): add hand-written notices to third-party-notices.mjs instead`);

/** @type {Map<string, { name: string, version: string, identifier?: string, text?: string }>} */
const packages = new Map();
for (const f of inputs) for (const p of JSON.parse(readFileSync(join(data, f), "utf8"))) packages.set(`${p.name}@${p.version}`, p);
const bundled = readdirSync(dist, { recursive: true, encoding: "utf8" })
  .filter((f) => /\.(?:js|css|html)$/.test(f))
  .map((f) => readFileSync(join(dist, f), "utf8"));
for (const c of COPIED) if (bundled.some((text) => text.includes(c.marker))) packages.set(`${c.name}@${c.version}`, c);
const entries = [...packages.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, p]) => p);
for (const p of entries) {
  if (!p.identifier) fail(`${p.name} ${p.version} declares no license: check its terms by hand before it ships`);
  if (!p.text) fail(`${p.name} ${p.version} ships no license file, so its notice can't go with the bundle`);
}

const apache = entries.filter((p) => (/\bApache-2\.0\b/i.test(p.identifier) || p.text.includes("Apache License, Version 2.0")) && !p.text.includes(APACHE_TERMS));
const apacheText = apache.length ? readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8").trim() : "";
if (apache.length && !apacheText.includes(APACHE_TERMS)) fail("the repository's LICENSE isn't the Apache License 2.0 text");

const section = (title, body) => `${RULE}\n${title}\n${RULE}\n\n${body.trim()}\n`;
const notices = [
  "Third-party notices\n\nThe files in this directory bundle the packages below. Each one's license follows, as the package ships it.\n",
  ...entries.map((p) => section(`${p.name} ${p.version} (${p.identifier})`, p.text)),
  ...(apache.length ? [section(`The Apache License 2.0, which ${apache.map((p) => p.name).join(" and ")} names`, apacheText)] : []),
].join("\n");
writeFileSync(out, notices);
for (const f of inputs) rmSync(join(data, f));
if (readdirSync(data).length === 0) rmSync(data, { recursive: true });
console.log(`third-party-notices: ${out}, ${entries.length} packages`);
