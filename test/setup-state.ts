import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach } from "vitest";
import { resetDraftPrPages } from "../src/core/draft-taken.js";

// Docsworth keeps per-user state (audit logs, mirror ownership records) under
// $XDG_STATE_HOME. Tests must never touch the real one, so each worker gets its own.
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "docsworth-test-state-"));

// draft_page keeps each open draft PR's pages by its head commit. The fake GitHub's commit ids
// don't hash the tree, so two tests can share one with different files: each test starts empty.
beforeEach(() => resetDraftPrPages());
