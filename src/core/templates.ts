import type { NewPageType } from "./new-page.js";

// Where each type of new page goes, and the body it starts from. Data only, so the web app's
// Capture form can import it without pulling in the rest of core. A template lints clean where
// draft_page puts it (test/templates.test.ts), and the runbook's sections are the skills
// compiler's (docs/format-spec.md, "Runbook sections"). Each section holds a prompt in italics,
// for the author to replace.

/** Where each type goes under the knowledge root, unless a directory is given. */
export const NEW_PAGE_DIR: Readonly<Record<NewPageType, string>> = { runbook: "runbooks", service: "services", guide: "guides", policy: "policies" };

/** The body a new page of each type starts from. */
export const PAGE_TEMPLATES: Readonly<Record<NewPageType, string>> = {
  runbook: [
    "## When to use",
    "",
    "_The alert, symptom or request that calls for this, one per line._",
    "",
    "## Steps",
    "",
    "1. _The first action, with its exact command. For a value that can be looked up, write where to look, not the value._",
    "",
    "## Checks",
    "",
    "- _How to tell it worked._",
    "",
    "## Rollback",
    "",
    "_How to undo it, or why it can't be undone._",
    "",
  ].join("\n"),
  service: [
    "## What it does",
    "",
    "_What the service is for, and who uses it._",
    "",
    "## Dependencies",
    "",
    "- _A service or store it needs, and what happens when that's down._",
    "",
    "## SLOs",
    "",
    "- _Its availability or latency targets, and where they're measured._",
    "",
    "## On-call",
    "",
    "_Who's paged, and the runbooks to start from._",
    "",
  ].join("\n"),
  guide: [
    "## Before you start",
    "",
    "_What the reader needs first: access, tools, pages to read._",
    "",
    "## Steps",
    "",
    "1. _The first thing to do._",
    "",
    "## Next",
    "",
    "_Where to go from here._",
    "",
  ].join("\n"),
  policy: [
    "## Purpose",
    "",
    "_What this policy protects, and why it exists._",
    "",
    "## Scope",
    "",
    "_Who and what it applies to._",
    "",
    "## Policy",
    "",
    "- _Each rule, one to a line._",
    "",
    "## Exceptions",
    "",
    "_How to ask for one, and who approves it._",
    "",
  ].join("\n"),
};
