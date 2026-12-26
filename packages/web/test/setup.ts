import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";

// As in core's tests: Docsworth's per-user state goes to a temporary directory, never the real one.
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "docsworth-web-test-state-"));
// Core's test helpers read examples/acme from the repository root, as core's tests run there.
process.chdir(process.env.DOCSWORTH_REPO_ROOT!);

// A view waits on a real server in another process. vi.waitFor gives up after 1 s unless told
// otherwise, which a busy machine or CI's runner can take. A wait ends as soon as what it waits for
// is so: this only makes one that never is so later to say it.
const waitFor = vi.waitFor;
vi.waitFor = (callback, options) => waitFor(callback, { timeout: 8000, ...(typeof options === "number" ? { timeout: options } : options) });
