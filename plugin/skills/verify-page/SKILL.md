---
name: verify-page
description: Walk a page's owner through checking that a knowledge page is still true, fix what is not via a proposed edit, then verify it, which resets its review clock. Use when someone says "verify this runbook", "this page is overdue", "re-verify our team's docs", or after the weekly owner digest lists pages due for review.
---

# Verify a page

Verification is the owning team saying "this is still true", and it's what lets agents
cite the page. Only a member of the page's `owner_team` can verify it. The `verify` tool
enforces that, so check membership before doing a long walkthrough.

## 1. Pick the page

If the user named a page, `read` it with `include_stale: true`. The page you're verifying is
usually past its review date, and without the flag `read` leaves such a page's text out. If they named a team, call `stale` with
`owner_team` and offer the overdue pages oldest first, then the pages that are due soon.
Show the page's `owner_team`, `last_verified`, `due` and `flags` before starting. If `stale`
lists the page with `reason: source_changed`, a file it describes changed since it was last
verified: walk through the page against that change (`compare_url`) in step 2.

## 2. Walk through it with the owner

Go section by section: *When to use*, *Steps*, *Checks*, *Rollback*. For each one, ask
the owner a concrete question rather than "is this right?". For example:

- "Is `shipyard deploy` still the command?"
- "Is the canary still 5% → 25% → 100%?"
- "Does this alert still exist under this name?"

Where a step names something you can check without changing anything, offer to check it
and run it only after the owner agrees. Examples are a CLI's `--help`, a file in the
repo, or a dashboard URL. Never run a mutating command as part of verification.

Record every answer. Anything wrong or out of date becomes an edit in step 3.

## 3. Fix first, then verify

- **If anything needs changing:** call `propose_edit` with the exact edits and a
  `reason` that says it came from verification. Verify only once those changes are
  merged: `check_pr` with the edit's `pr_number` says whether it is. Verifying a page you know is wrong defeats the gate.
- **If everything is still true:** call `verify` with the page id. For a canonical page it
  records the verification at once, with no PR (`recorded`: the record's commit and link), and
  the page is citable again; for a draft it opens a PR that sets `last_verified` to today. Either
  way it moves each of the page's `sources` to its repository's current commit. A source that's
  gone or can't be read keeps its commit, and the result says so: tell the owner to remove or
  replace it. Each moved pin's `change.state` says how the file compares with the commit it was
  pinned at:
  - `changed`: the file changed since the page was last checked against it, and `stale` won't
    report it again. If the walkthrough didn't cover that change, give the owner the
    `compare_url` now, and propose an edit if the page no longer matches.
  - `unchanged`: nothing to add.
  - `unchecked`: they couldn't be compared (the `reason` says why). Give the owner the
    source's `repo`, `path`, `from` and `to`, and ask them to check the page against the
    file by hand.

  If it's refused because the user isn't on the owning
  team, say which team can verify it and stop.

## 4. Report

Give the record's link or the PR URL, the edit PRs, the new review due date, and anything the
owner was unsure about. Log the unsure items as `TODO(owner):` lines in a proposed edit rather than
dropping them.
