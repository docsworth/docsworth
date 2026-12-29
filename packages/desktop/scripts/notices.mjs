// What's in the app that others wrote: their licenses, in one file, and a list of the parts (an SBOM,
// CycloneDX), which is the CLI's with Node and Sparkle added.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const RULE = "=".repeat(80);
const LICENSE = /^(licen[cs]e|copying|notice)([-.].*)?$/i;

/**
 * @param {{ cli: string, resources: string, packages: string[], parts: { name: string, version: string, license: string, text: string, url: string, sha256: string }[], sbom: any }} what
 *   `packages`: the CLI's, as their places in it. `parts`: what npm knows nothing of. `sbom`: the CLI's (`shippedSbom`).
 */
export function writeNotices({ cli, resources, packages, parts, sbom }) {
  const sections = parts.map((p) => [`${p.name} ${p.version} (${p.license})`, p.text]);
  for (const at of packages) {
    const { name, version, license } = JSON.parse(readFileSync(join(cli, at, "package.json"), "utf8"));
    const files = readdirSync(join(cli, at)).filter((f) => LICENSE.test(f)).sort();
    if (!license || !files.length) throw new Error(`${name} ${version} ships ${license ? "no license file" : "without naming its license"}: check its terms by hand before it's in a download`);
    sections.push([`${name} ${version} (${license})`, files.map((f) => readFileSync(join(cli, at, f), "utf8").trim()).join("\n\n")]);
  }
  const web = join(cli, "dist/web/THIRD-PARTY-NOTICES.txt");
  if (!existsSync(web)) throw new Error(`the CLI has no ${basename(web)} for its web app`);
  const text = ["Third-party notices", "Docsworth for the Mac holds the parts below. Each one's license follows, as it ships it.", ...sections.map(([title, body]) => `${RULE}\n${title}\n${RULE}\n\n${body.trim()}`), `${RULE}\nThe web app\n${RULE}\n\n${readFileSync(web, "utf8").trim()}`];
  writeFileSync(join(resources, "THIRD-PARTY-NOTICES.txt"), `${text.join("\n\n")}\n`);

  sbom.components.push(...parts.map((p) => ({ "bom-ref": `${p.name}@${p.version}`, type: "library", name: p.name, version: p.version, licenses: [{ license: { id: p.license } }], hashes: [{ alg: "SHA-256", content: p.sha256 }], externalReferences: [{ type: "distribution", url: p.url }] })));
  writeFileSync(join(resources, "sbom.cdx.json"), `${JSON.stringify(sbom, null, 2)}\n`);
}
