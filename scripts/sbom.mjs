// The CLI's SBOM (CycloneDX), on stdout: the packages it needs when it runs, each once. The release and CI run it in
// the repository's root, after `npm ci`.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { shippedSbom } from "../packages/desktop/scripts/shipped.mjs";

const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const all = JSON.parse(execFileSync("npm", ["sbom", "--sbom-format", "cyclonedx"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
process.stdout.write(`${JSON.stringify(shippedSbom(all, lock), null, 2)}\n`);
