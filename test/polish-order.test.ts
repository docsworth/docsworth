import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { POLISH_MAX_CHARS, polishChanges } from "../src/core/polish.js";
import { loadRepo } from "../src/core/repo.js";
import { ACME, bestInTurns, threadMs } from "./helpers.js";

// The order a page states: its numbered steps, "A, then B", "if C, X", and the heading a numbered step
// is under. (Code's own order is polish.test.ts's.) What a polish may do to order is here too: a check
// that refuses good polishes is worse than none.

const fm = "---\nid: rb-x\ntitle: X\n---\n";
const changes = (before: string, after: string) => polishChanges(fm + before, fm + after);
const steps = (...s: string[]) => s.map((x, i) => `${i + 1}. ${x}\n`).join("");

describe("polish guard: the order a page states", () => {
  it("refuses numbered steps that trade places, one with a command and one without", () => {
    expect(changes(steps("Back up the database.", "Run `migrate`."), steps("Run `migrate`.", "Back up the database."))).toEqual([
      'moved the step "Run `migrate`." before "Back up the database." (numbered steps keep their order)',
    ]);
  });

  it("refuses them reworded, split in two, or in a list of their own", () => {
    const before = steps("Drain the node and wait for its jobs to end.", "Tell the on-call engineer what you did.", "Close the ticket.");
    const moved = (after: string) => expect(changes(before, after)).toEqual([expect.stringMatching(/^moved the step "Tell the on-call engineer what you did\." before "Drain the node and wait for its jobs to end\."/)]);
    moved(steps("Tell the on-call engineer.", "Drain the node, and wait until its jobs end.", "Close the ticket."));
    moved(steps("Tell the on-call engineer.", "Drain the node.", "Wait for its jobs to end.", "Close the ticket."));
    moved(`${steps("Tell the on-call engineer what you did.")}\n### The node\n\n${steps("Drain the node and wait for its jobs to end.", "Close the ticket.")}`);
  });

  it("refuses steps inside a step that trade places", () => {
    const nested = (a: string, b: string) => `1. Prepare the cluster.\n   1. ${a}\n   2. ${b}\n2. Close the ticket.\n`;
    expect(changes(nested("Drain the node.", "Tell the on-call."), nested("Tell the on-call.", "Drain the node."))).toEqual([expect.stringContaining('moved the step "Tell the on-call." before "Drain the node."')]);
  });

  it("refuses a step moved to the end, said for each step it now follows", () => {
    expect(changes(steps("Drain the node.", "Tell the on-call.", "Close the ticket."), steps("Tell the on-call.", "Close the ticket.", "Drain the node."))).toEqual([
      expect.stringContaining('moved the step "Tell the on-call." before "Drain the node."'),
      expect.stringContaining('moved the step "Close the ticket." before "Drain the node."'),
    ]);
  });

  it("refuses a step of steps that trades places, its own words changed", () => {
    const after = "1. Close the ticket.\n2. Prepare:\n   1. Drain the node.\n   2. Tell the on-call.\n";
    expect(changes("1. Get ready:\n   1. Drain the node.\n   2. Tell the on-call.\n2. Close the ticket.\n", after)).toEqual([expect.stringContaining('moved the step "Close the ticket." before "Get ready:"')]);
  });

  it.each([
    ["nothing but a command", steps("Back up the database.", "`migrate`"), steps("`migrate`", "Back up the database.")],
    ["words that aren't both steps'", steps("Drain the worker.", "Restart the worker."), steps("Restart the worker.", "Drain the worker.")],
    ["a single word", steps("Stop it.", "Restart it."), steps("Restart it.", "Stop it.")],
    ["other endings", steps("Checking the backups.", "Draining the nodes."), steps("Drain the node.", "Check the backup.")],
    ["many small words", steps("Drain the node.", "Tell the on-call."), steps("Tell the on-call what it is that you will do, and to which of them.", "Drain the node.")],
    ["two spaces after a full stop, and a wrapped line", "Stop the worker.  Then drain\nthe  node.\n", "Drain the node.  Then stop\nthe  worker.\n"],
    ["a straight quote for a curly one", "Drain the node, then read the team\u2019s notes.\n", "Read the team's notes, then drain the node.\n"],
    ["in a table", "| Task | How |\n|---|---|\n| Upgrade | Back up the database, then start the migration. |\n", "| Task | How |\n|---|---|\n| Upgrade | Start the migration, then back up the database. |\n"],
  ])("knows a clause through %s", (_what, before, after) => {
    expect(changes(before, after)).toHaveLength(1);
  });

  it("quotes a clause as the page shows it, whatever characters its entities stand for", () => {
    // U+0001 and U+0002 are the module's own marks for a code span.
    expect(changes(steps("Drain &#1;0&#2; it.", "Tell the on-call."), steps("Tell the on-call.", "Drain &#1;0&#2; it."))).toEqual([expect.stringContaining('before "Drain 0 it."')]);
  });

  it.each([
    ["in one sentence", "Back up the database, then run `migrate`.\n", "Run `migrate`, then back up the database.\n"],
    ["as two sentences", "Back up the database. Then run `migrate`.\n", "Run `migrate`. Then back up the database.\n"],
    ["after another sentence", "Tell the on-call. Back up the database, then run `migrate`.\n", "Tell the on-call. Run `migrate`, then back up the database.\n"],
    ["with most of their words the same", "Drain the payments worker, then restart the payments worker.\n", "Restart the payments worker, then drain the payments worker.\n"],
    ["with 'and then'", "Drain the node and then tell the on-call.\n", "Tell the on-call and then drain the node.\n"],
    ["put in a numbered list", "Drain the node, then tell the on-call.\n", steps("Tell the on-call.", "Drain the node.")],
    ["with a condition between them", "Drain the node, then restart the worker if it lags.\n", "Restart the worker if it lags, then drain the node.\n"],
    ["with a 'first' on what came second", "Back up the database, then run `migrate`.\n", "First run `migrate`, then back up the database.\n"],
    ["with a 'finally' on what came first", "Back up the database, then run `migrate`.\n", "Run `migrate`. Finally, back up the database.\n"],
    ["with a 'first' that was there already, on what came first", "Restart the first replica, then back up the database.\n", "Back up the database, then restart the first replica.\n"],
    ["with a 'first' that was there already", "Back up the database, then restart the first replica.\n", "Restart the first replica, then back up the database.\n"],
  ])("refuses 'A, then B' turned round: %s", (_what, before, after) => {
    expect(changes(before, after)).toEqual([expect.stringMatching(/^moved ".*" before ".*" \(the page says one, then the other\)$/)]);
  });

  it.each([
    ["the condition moved on to the next sentence", "If the replica lags, stop. Restart the job.\n", "Stop. If the replica lags, restart the job.\n"],
    ["the two actions swapped", "When the alert fires, open the dashboard. Page the owner.\n", "When the alert fires, page the owner. Open the dashboard.\n"],
    ["the condition written with a 'then' and no comma", "If the replica lags then stop. Restart the job.\n", "Stop. If the replica lags then restart the job.\n"],
    ["a condition with two actions, moved on to a third", "If the replica lags, stop the job, then page the owner. Restart the worker.\n", "Stop the job, then page the owner. If the replica lags, restart the worker.\n"],
    ["two conditions' actions swapped", "If the disk is full, delete the logs. If the queue is stuck, restart the worker.\n", "If the disk is full, restart the worker. If the queue is stuck, delete the logs.\n"],
  ])("refuses a condition that governs another action: %s", (_what, before, after) => {
    expect(changes(before, after)).toContainEqual(expect.stringMatching(/^made ".*" the condition for ".*", not ".*"$/));
  });

  it("refuses a numbered step under another heading", () => {
    const page = (a: string[], b: string[]) => `## Steps\n\n${steps(...a)}\n## Rollback\n\n${steps(...b)}`;
    const tell = "Tell the on-call. Write it in the log.";
    expect(changes(page(["Drain the node.", tell], ["Undo the change."]), page(["Drain the node."], ["Undo the change.", tell]))).toEqual([
      'moved the step "Tell the on-call." from "Steps" to "Rollback"',
    ]);
    const parts = (a: string, b: string) => `## ${a}\n\n### Database\n\n${steps("Back up the database.")}\n## ${b}\n\n### Recovery\n\n${steps("Restore the snapshot.")}`;
    expect(changes(parts("Steps", "Rollback"), parts("Rollback", "Steps"))).toEqual([
      'moved the step "Back up the database." from "Steps" to "Rollback"',
      'moved the step "Restore the snapshot." from "Rollback" to "Steps"',
    ]);
  });
});

describe("polish guard: an order it leaves alone", () => {
  it.each([
    ["a paragraph split into numbered steps", "Drain the node and tell the on-call. Run `migrate`, then check the dashboard.\n", steps("Drain the node.", "Tell the on-call.", "Run `migrate`.", "Check the dashboard.")],
    ["steps reworded in place", steps("Back up the database.", "Run `migrate`."), steps("Take a backup of the database first.", "Then run `migrate`.")],
    ["a step split in two", steps("Drain the node, wait for its jobs to end.", "Close the ticket."), steps("Drain the node.", "Wait for its jobs to end.", "Close the ticket.")],
    ["two steps joined", steps("Drain the node.", "Tell the on-call.", "Close the ticket."), steps("Drain the node and tell the on-call.", "Close the ticket.")],
    ["a warning lifted out of the steps", steps("Drain the node.", "Never purge the whole account."), `**Never purge the whole account.**\n\n${steps("Drain the node.")}`],
    ["'then' said another way", "Wait for the drain, then check the dashboard.\n", "Then check the dashboard, after you wait for the drain.\n"],
    ["'then' written as 'prior to that'", "Back up the production database, then restart the worker.\n", "Restart the worker. Prior to that, back up the production database.\n"],
    ["two steps joined, their order said in words", steps("Tell the on-call.", "Drain the node."), steps("Drain the node. Tell the on-call before you do.")],
    ["a step reworded past matching, beside one like it", steps("Restart the worker and watch the log.", "Drain the queue.", "Restart the worker."), steps("Bounce it with its output open.", "Drain the queue.", "Restart the worker.")],
    ["a step reworded past matching, two of its words in a longer sentence", steps("Restart the worker.", "Drain the node, which takes a while."), steps("Bring it up again.", "Drain the node.", "That takes about a minute, as with any worker restart.")],
    ["a step reworded past matching, one of its words in another", steps("Purge the cache.", "Tell the on-call."), steps("Empty the CDN.", "Tell the on-call.", "File it, with the cache time and your name.")],
    ["an action named before the page says to do it", "Read the log, then restart the worker and tell the on-call engineer.\n", "You may have to restart the worker. Read the log, then bounce it and call the engineer on duty.\n"],
    ["'then' written as 'once' or 'when'", "Back up the database, then restart the worker.\n", "Restart the worker once the database is backed up.\n"],
    ["a condition after an 'and', in a sentence of its own", "Check the queue, and if the worker is stuck then restart the job.\n", "Check the queue. If the worker is stuck, restart the job.\n"],
    ["a condition after an 'and' and an action, in a sentence of its own", "Open the dashboard, and if the worker is stuck then restart the job.\n", "Open the dashboard. If the worker is stuck, restart the job.\n"],
    ["a condition after an 'and', written last", "Check the queue, and if the worker is stuck, restart the job.\n", "Check the queue. Restart the job if the worker is stuck.\n"],
    ["a condition over two actions, written first", "Stop the job, then page the owner, if the replica lags.\n", "If the replica lags, stop the job. Then page the owner.\n"],
    ["a step split in two, one of its halves short", steps("Check that the backup finished.", "Restart the worker and see that it comes up."), steps("Make sure the backup is complete.", "Restart the worker.", "Check it.")],
    ["an explanation before a sentence that opens with 'Then'", "Drain the node. Draining loses no queued work. Then restart the worker.\n", "Drain the node, then restart the worker. Draining loses no queued work.\n"],
    ["an explanation in the step before one that opens with 'Then'", steps("Drain the node. Draining loses no queued work.", "Then restart the worker."), `${steps("Drain the node.", "Then restart the worker.")}\nDraining loses no queued work.\n`],
    ["an explanation moved out of a step that's repeated elsewhere", `## Notes\n\nIt's quick.\n\n## Steps\n\n${steps("Drain the node.", "Restart the worker. Queued jobs survive a restart.")}\n## Rollback\n\n${steps("Restart the worker.")}`, `## Notes\n\nIt's quick. Queued jobs survive a restart.\n\n## Steps\n\n${steps("Drain the node.", "Restart the worker.")}\n## Rollback\n\n${steps("Restart the worker.")}`],
    ["an explanation moved out of a step whose action is one word", `## Notes\n\nIt's quick.\n\n## Steps\n\n${steps("Restart it. Restarts lose no queued work.")}`, `## Notes\n\nIt's quick. Restarts lose no queued work.\n\n## Steps\n\n${steps("Restart it.")}`],
    ["an explanation moved out of a step whose action is also reworded", `## Notes\n\nIt's quick.\n\n## Steps\n\n${steps("Drain the node. Draining loses no queued work.")}`, `## Notes\n\nIt's quick. Draining loses no queued work.\n\n## Steps\n\n${steps("Take it out of rotation.")}`],
    ["an explanation in a paragraph of its own, before a step that opens with 'Then'", "1. Drain the node.\n\n   Draining loses no queued work.\n\n2. Then restart the worker.\n", `${steps("Drain the node.", "Then restart the worker.")}\nDraining loses no queued work.\n`],
    ["an explanation before 'Then', the action reworded", "Drain the node. Draining loses no queued work. Then restart the worker.\n", "Take the node out of rotation, then restart the worker. Draining loses no queued work.\n"],
    ["what the steps are for, said before them", "Drain the node, then restart the worker.\n", `To restart the worker:\n\n${steps("Drain the node.", "Restart it.")}`],
    ["what the steps are for, in a line that ends with a colon", "Drain the node, then restart the worker.\n", `Restarting the worker:\n\n${steps("Drain the node.", "Restart it.")}`],
    ["what 'it' was, named in another step", steps("Take down the payments worker.", "Drain the queue.", "Bring it back up."), steps("Stop the worker.", "Drain the queue.", "Start the payments worker.")],
    ["what 'it' was, named only in another step", steps("Take down the payments worker.", "Drain the queue.", "Bring it back up."), steps("Stop it.", "Drain the queue.", "Start the payments worker.")],
    ["a longer step that names all of a short one", steps("See that the release is healthy.", "Drain the queue.", "Check the logs."), steps("Check the deploy dashboard, the error budget and the logs.", "Drain the queue.", "Read what the worker printed.")],
    ["a pair of steps with one verb, the first joined to the next, the last one's \"them\" named", steps("Turn off the pager alerts.", "Tell the on-call engineer in the incident channel.", "Restart the worker.", "Turn them back on."), steps("Turn off the pager alerts and tell the on-call engineer in the incident channel.", "Restart the worker.", "Turn the pager alerts back on.")],
    ["a pair of steps with one verb, the first reworded, the last one's \"them\" named", steps("Turn off the pager alerts.", "Restart the worker.", "Turn them quickly back on."), steps("Disable the pager alerts.", "Restart the worker.", "Turn the pager alerts back on.")],
    ["another step reworded with half of a step's words", steps("Take down the payments worker.", "Drain the queue.", "Bring it back up."), steps("Stop the worker.", "Drain the queue.", "Take payments live again.")],
    ["a step reworded past matching, before one it reads like", steps("Restart the worker again.", "Drain the queue.", "Restart the worker."), steps("Bounce it.", "Drain the queue.", "Restart the worker.")],
    ["a step taken out of the list, its command in another step too", steps("Run `migrate` on staging.", "Drain the node.", "Run `migrate` on production."), `Run \`migrate\` on staging.\n\n${steps("Drain the node.", "Run `migrate` on production.")}`],
    ["a command explained before the sentence that runs it", "Back up the database, then run `migrate`.\n", "`migrate` needs a fresh backup. Back up the database, then run it.\n"],
    ["what the steps do, in a sentence of its own before them", "Drain the node, then restart the worker.\n", "Plan the worker restart for a quiet hour. Drain the node, then restart it.\n"],
    ["an 'if' that means 'whether', the answer made a condition", "Check the consumer logs to see if the queue is stuck. If so, restart the worker.\n", "Check the consumer logs. If the queue is stuck, restart the worker.\n"],
    ["a condition made an 'if' that means 'whether'", "Check the consumer logs. If the queue is stuck, restart the worker.\n", "Check the consumer logs to see if the queue is stuck. If so, restart the worker.\n"],
    ["an 'if' that means 'whether', after who is asked", steps("Ask the owner if the page is still used.", "If so, renew it."), steps("Ask the owner.", "If the page is still used, renew it.")],
    ["an 'if' that means 'whether', after 'tell'", "Read the hit rate to tell if the cache is cold. If so, warm it up.\n", "Read the hit rate. If the cache is cold, warm it up.\n"],
    ["a name given where a step first needs it, not where it was", steps("Create a branch.", "Commit your changes.", "Push `release/next`."), steps("Create the `release/next` branch.", "Commit your changes.", "Push the branch.")],
    ["a file named where a step first needs it, not where it was", steps("Open the config file.", "Set the timeout to 30 seconds.", "Save `config.yaml`."), steps("Open `config.yaml`.", "Set the timeout to 30 seconds.", "Save the file.")],
    ["an 'if' that means 'whether', after a verb no list has", "Read the consumer logs to figure out if the queue is stuck. If so, restart the worker.\n", "Read the consumer logs. If the queue is stuck, restart the worker.\n"],
    ["a condition made an 'if' that means 'whether', after a verb no list has", "Read the consumer logs. If the queue is stuck, restart the worker.\n", "Read the consumer logs to figure out if the queue is stuck. If so, restart the worker.\n"],
    ["an action made the condition of what it causes", "Drain the node, then restart the worker. Its jobs move elsewhere.\n", "When you drain the node, its jobs move elsewhere. Then restart the worker.\n"],
    ["\"it\" named in one condition, and put for the name in another", steps("Upload the file. If the upload fails, retry the upload.", "Run the import. If it fails, page the data team."), steps("Upload the file. If it fails, retry the upload.", "Run the import. If the import fails, page the data team.")],
    ["a section moved up that says the same as another, that one reworded", "## Drain\n\nDrain the node, then tell the on-call.\n\n## Restart\n\nTell the on-call. Restart the worker.\n", "## Restart\n\nTell the on-call. Restart the worker.\n\n## Drain\n\nDrain the node, then let everyone know.\n"],
    ["a condition that's no longer one", "If the queue is full, page the owner. Restart the worker.\n", "Page the owner. The queue is full, then restart the worker.\n"],
    ["what a later step is about, named in the first, that step reworded", steps("Take a backup.", "Stop the app.", "Migrate the EU orders database."), steps("Back up the EU orders database.", "Stop the app.", "Run the migration.")],
    ["what a later step is about, named in the first, that step joined to the next", steps("Take a backup.", "Stop the app.", "Migrate the orders database.", "Check the row counts."), steps("Back up the orders database.", "Stop the app.", "Migrate it and check the row counts.")],
    ["a step of one word, its word in another", steps("Back up.", "Run the migration.", "Restart it."), steps("Take a backup.", "Run the migration.", "Bring it back.")],
    ["a file a later step saves, opened by name in the first", steps("Edit the settings.", "Set the timeout to 30 seconds.", "Save the new `config.yaml`."), steps("Open the new `config.yaml`.", "Set the timeout to 30 seconds.", "Write the file back.")],
    ["an action said twice", "Drain the node, then restart the worker.\n", "You restart the worker here. Drain the node, then restart the worker.\n"],
    ["a condition over two actions, where one said its order", "If the deploy fails, page the owner. Roll back first.\n", "If the deploy fails, roll back, then page the owner.\n"],
    ["'if' with a 'then' and no comma", "If the replica lags then stop the job.\n", "Stop the job if the replica lags.\n"],
    ["'if' with a 'then'", "If the replica lags, then stop the job.\n", "Stop the job if the replica lags.\n"],
    ["a step's explanation moved to another section", "## Notes\n\nIt's quick.\n\n## Steps\n\n1. Restart the worker. Restarts lose no queued work.\n", "## Notes\n\nIt's quick. Restarts lose no queued work.\n\n## Steps\n\n1. Restart the worker.\n"],
    ["'then' written as 'last'", "Drain the node, then close the incident's ticket in Linear.\n", "Close the incident's ticket in Linear last. Drain the node.\n"],
    ["'then' written as 'first'", "Back up the database, then run `migrate`.\n", "Run `migrate`. Back up the database first.\n"],
    ["a condition written last", "If the replica lags, stop. Restart the job.\n", "Stop if the replica lags. Restart the job.\n"],
    ["what a condition governs split in two", "The manager keeps the old secret; restore it from the backup bucket if the new cert breaks clients.\n", "If the new cert breaks clients, restore the old secret the manager keeps. It's in the backup bucket.\n"],
    ["a condition over a list", "If the replica lags, stop the job. Tell the on-call.\n", `If the replica lags:\n\n${steps("Stop the job.", "Tell the on-call.")}`],
    ["bullets reordered", "- Drain the node.\n- Tell the on-call.\n", "- Tell the on-call.\n- Drain the node.\n"],
    ["sentences reordered", "The node holds the queue. Its owner is the platform team.\n", "Its owner is the platform team. The node holds the queue.\n"],
  ])("%s", (_what, before, after) => {
    expect(changes(before, after)).toEqual([]);
  });

  it("a section without code moved, its steps with it", () => {
    const section = (name: string, ...s: string[]) => `## ${name}\n\n### Steps\n\n${steps(...s)}\n`;
    const [primary, replica] = [section("Primary", "Back up the database.", "Sign in to the console."), section("Replica", "Restart the worker.", "Close the ticket.")];
    expect(changes(primary + replica, replica + primary)).toEqual([]);
  });

  it("a step under a heading that's new or reworded, or moved into another section with its own", () => {
    const list = steps("Drain the node.", "Tell the on-call.");
    const rollback = "\n## Rollback\n\nUndo it.\n";
    expect(changes(`## Steps\n\n${list}`, `## Steps\n\n### Prepare\n\n${list}`)).toEqual([]);
    expect(changes(`## Steps\n\n${list}${rollback}`, `## Procedure\n\n${list}${rollback}`)).toEqual([]);
    expect(changes(`## Prepare\n\n${list}\n## Steps\n\nDeploy.\n`, `## Steps\n\n### Prepare\n\n${list}\nDeploy.\n`)).toEqual([]);
    // Two sections made one, and a section made of a list's last step.
    expect(changes(`## Prepare\n\n${list}\n## Steps\n\nDeploy.\n`, `## Steps\n\n${list}\nDeploy.\n`)).toEqual([]);
    expect(changes(`## Steps\n\n${steps("Drain the node.", "Read the dashboard.")}`, `## Steps\n\n${steps("Drain the node.")}\n## Checks\n\n${steps("Read the dashboard.")}`)).toEqual([]);
  });

  it("every page of the example as it is, and with its steps' like repeated", () => {
    for (const page of loadRepo(ACME).pages.values()) {
      const text = readFileSync(join(ACME, page.path), "utf8");
      expect(polishChanges(text, text), page.path).toEqual([]);
    }
    const alike = `## Order\n\n${steps("Write the plan, then build it.", "Write the tests, then build it.", "Write the docs, then ship it.")}\n## Notes\n\n${steps("Write the plan.", "Build it.")}`;
    expect(changes(alike, alike)).toEqual([]);
  });

  // Written after the rules were tuned, on pages the sample they were tuned on doesn't have: as free
  // with sentences, joins, splits, conditions and headings as the skill allows, every order kept.
  it.each([
    ["payments-webhook-backlog", `# Webhook backlog

## When to use

Reach for this runbook when either is true:

- Merchants report that webhook events are missing.
- More than 50,000 messages wait in the \`webhook-dispatch\` queue.

## Steps

1. See whether the consumers are healthy:

   \`kubectl -n payments get pods -l app=webhook-dispatcher\`

2. Add dispatchers:

   \`kubectl -n payments scale deploy/webhook-dispatcher --replicas=24\`

3. Some merchants may be returning 5xx. Pause redelivery to them:

   \`payctl webhooks pause --failing\`

## Checks

- Deliveries succeed at a rate above 98%.
- The webhooks dashboard shows queue depth going down.

## Rollback

1. Once depth is under 1,000, scale back to 6 replicas.
2. Resume the merchants you paused: \`payctl webhooks resume --all\`.
`],
    ["rollback-deploy", `# Roll back a deploy

Use this when a deploy reached 100% and then error rate or latency regressed, or when an incident commander asks for a rollback.

## Steps

### Roll back

1. Look up the last good SHA: \`shipyard history <service> --env prod\`.
2. Roll back to it: \`shipyard rollback <service> --env prod --to <sha>\`. The canary is skipped.

### Tell people

1. Post in \`#deploys\`. If an incident channel is open, announce the rollback there too.

## Checks

- The error rate is back at its pre-deploy baseline within 5 minutes.
- Every pod is on the previous SHA, as \`shipyard status <service>\` shows.

## Rollback

Once the newer SHA is fixed, redeploy it with [Deploy to production](deploy-production.md). A rollback is itself reversible.
`],
    ["rotate-tls-certs", `# Rotate TLS certificates

cert-manager issues certificates from Let's Encrypt. They renew automatically 30 days before they expire.

## When to use

Rotate by hand only in one of these cases:

- Renewal is stuck: the \`CertificateExpiringSoon\` alert fires with under 14 days left.
- A private key is compromised, or may have leaked.

## Steps

1. Look for the certificate with \`kubectl get certificate -A | grep <hostname>\`.
2. Reissue it by force: \`cmctl renew <certificate> -n <namespace>\`.
3. To have a new key generated when the key leaked, first delete the secret:

   \`kubectl delete secret <certificate>-tls -n <namespace>\`

## Checks

- In \`kubectl describe certificate <certificate>\`, look for \`Ready=True\` and a new \`Not After\`.
- The new serial number is what \`openssl s_client -connect <hostname>:443\` presents.

## Rollback

If the new cert breaks clients, restore the previous secret revision, which cert-manager keeps. Run \`kubectl apply -f\` on the backup in the \`tls-backups\` bucket.
`],
    ["sre-page-escalation", `# Page escalation

## When to use

- The on-call needs another team.
- Nobody has acknowledged a page after 5 minutes.

## Steps

1. Wait for PagerDuty, which escalates by itself: to the secondary after 5 minutes, and to the team lead after 15.
2. Use \`/page <team>\` in the incident channel if you need to pull in another team.
3. Page the \`eng-leadership\` schedule as well when it's a SEV1 outside business hours.

## Checks

- Within 15 minutes, a responder has acknowledged every page.

## Rollback

- Once extra responders are no longer needed, release them: \`/page release <team>\`.
`],
    ["rotate-db-credentials", `# Rotate database credentials

Rotate on the 30-day schedule. If a credential may have leaked, rotate immediately.

## Steps

1. Trigger the rotation, then restart the service:
   1. \`vault write -force database/rotate-role/<service>-prod\`
   2. \`shipyard restart <service> --env prod\`, so that it picks up the new lease.

## Checks

- Postgres connection errors from the service stay at zero.
- The lease in \`vault read database/creds/<service>-prod\` was created in the last 5 minutes.

## Rollback

1. The previous credential stays valid for 1 hour. If connections fail, restart again.
2. If errors persist, page security.
`],
  ])("the example's %s, polished freely", (name, body) => {
    const page = loadRepo(ACME).pages.find((p) => p.path.endsWith(`/${name}.md`))!;
    const text = readFileSync(join(ACME, page.path), "utf8");
    expect(polishChanges(text, text.slice(0, text.indexOf("\n---\n", 4) + 5) + body)).toEqual([]);
  });
});

describe("polish guard: order on hostile input", () => {
  // As polish.test.ts holds the rest of the guard: against a benign page of the same size, in turns.
  const BENIGN = "1. Wait for the drain, then run `make deploy` and read [the guide](g.md).\n";
  const fill = (unit: string) => fm + unit.repeat(Math.floor((POLISH_MAX_CHARS - 100) / unit.length));
  // Words no ending is taken from, so no two are alike: a sentence of them all shares one with each.
  const letters = [..."bcdfghjklmnpqrtvwxz"];
  const consonants = letters.flatMap((a) => letters.flatMap((b) => letters.filter((c) => c !== b).map((c) => a + b + c)));
  const words = Array.from({ length: 9000 }, (_, i) => `w${i.toString(36)}x`);
  it.each([
    ["steps that read alike", fill("1. x\n")],
    ["sentences that read alike", fill("x. ")],
    ["conditions", fill("if x, y. ")],
    ["one 'then' after another", fill("a then b ")],
    ["one 'if' after another", fill("if a ")],
    ["spaces", fill(`x${" ".repeat(2000)}`)],
    ["lists nested in lists", `${fm}${"1. ".repeat(20_000)}x\n`],
    ["steps under deep nesting", `${fm}${"1. ".repeat(5000)}${"x. ".repeat(15_000)}\n`],
    ["words no two steps share", `${fm}${words.map((w) => `1. ${w}\n`).join("")}`.slice(0, POLISH_MAX_CHARS)],
    ["one long word", `${fm}a${".".repeat(POLISH_MAX_CHARS - 100)}x\n`],
    ["one long sentence beside each of its words", `${fm}${consonants.join(" ")}. ${consonants.join(". ")}.\n`],
    ["one long sentence", `${fm}${words.join(" ")}`.slice(0, POLISH_MAX_CHARS)],
  ])("%s", (what, page) => {
    const check = (text: string) => polishChanges(text, text);
    const t0 = threadMs();
    expect(check(page)).toEqual([]);
    if (threadMs() - t0 < 250) return;
    const [hostile, benign] = bestInTurns(check, [page, fill(BENIGN)]);
    if (hostile >= 250) expect(hostile, `${what}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms for a benign page`).toBeLessThan(10 * benign);
  }, 120_000);
});
