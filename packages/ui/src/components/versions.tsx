import type { ComponentChildren } from "preact";
import { useEffect, useMemo } from "preact/hooks";
import type { DocsworthClient } from "../client.js";
import { type Target, titleLine, versionTarget } from "../headings.js";
import type { Capabilities, HistoryCompared, HistoryEntry, HistoryList, HistorySide, HistoryVersion } from "../types.js";
import { type Navigate, Link } from "./basics.js";
import { whoMade } from "./byline.js";
import { Loaded, useCall } from "./call.js";
import { ChangeView } from "./diff.js";
import type { CurrentPage } from "./nav.js";
import { Prose } from "./pages.js";
import { compareHref, pageHref, versionHref } from "./rail.js";
import { RestoreForm } from "./restore.js";
import { truthWords } from "./truth.js";

// A page's old versions in the web app: one to read, and any two compared. Part of the change
// view's chunk. A version comes redacted from the server (ui_history's `at` and `from`), and its
// text is drawn by the page view's own renderer. Its images aren't: the file there now may not be
// the one it had.

interface ViewProps {
  client: DocsworthClient;
  id: string;
  navigate: Navigate;
  /** The page, for the sidebar: once the version has loaded, or null where it can't. */
  onSettled: (page: CurrentPage | null, title: string | null) => void;
}

/** The commits the page's history lists, for the menus and the versions either side. */
const useVersions = (client: DocsworthClient, id: string) => useCall(() => client.call<HistoryList>("ui_history", { id, limit: 100 }), `versions:${id}`).data?.commits ?? [];

/** Tells the host which page the answer is of, for its sidebar, and its title there. */
function useSettled(id: string, call: { data?: { path: string; acl: string }; error?: unknown }, title: string | null, onSettled: ViewProps["onSettled"]) {
  useEffect(() => {
    if (call.data) onSettled({ id, path: call.data.path, acl: call.data.acl }, title);
    else if (call.error) onSettled(null, null);
  }, [call.data, call.error]);
}

function BackToPage({ id, navigate }: { id: string; navigate: Navigate }) {
  return (
    <Link href={pageHref(id)} navigate={navigate}>
      Back to today's page
    </Link>
  );
}

/** What stands in for a version with no text to show; null where there is one. */
function missingNote(v: HistorySide): string | null {
  if ("absent" in v) return "This change removed the page, so there's no text to show.";
  if ("withheld" in v) return "This version isn't shown here.";
  return null;
}

/** The facts a version had then, said as then: none of them is the page's today. */
function ThenFacts({ version }: { version: Extract<HistorySide, { body: string }> }) {
  const f = version.fields;
  return (
    <p class="dw-then">
      Then: {f.status} {f.type}, owned by {f.owner_team}, last verified {f.last_verified}
      {f.acl !== "internal" && `, for the ${f.acl} team`}
      {f.source_of_truth && `. Where its truth lived: ${truthWords(f.source_of_truth)}`}
    </p>
  );
}

const NO_LINKS: ReadonlyMap<string, string> = new Map();

interface Scrolls {
  target: Target | null;
  onTargetSettled: (key: number) => void;
}

function VersionText({ data, navigate, ...scrolls }: { data: HistoryVersion; navigate: Navigate } & Scrolls) {
  const { version } = data;
  const pageIds = useMemo(() => (data.links ? new Map(Object.entries(data.links)) : NO_LINKS), [data]);
  const missing = missingNote(version);
  if (missing !== null || !("body" in version)) return <p class="dw-muted">{missing}</p>;
  const line = titleLine(version.body, version.title);
  return (
    <>
      <h1>{version.title}</h1>
      <ThenFacts version={version} />
      {data.attachments > 0 && (
        <p class="dw-muted">
          Its {data.attachments === 1 ? "image or file isn't" : `${data.attachments} images and files aren't`} shown: what's there now may not be what this version had.
        </p>
      )}
      <Prose markdown={line === null ? version.body : version.body.slice(line.length)} before={line ?? undefined} pagePath={data.path} pageIds={pageIds} navigate={navigate} hashLinks codeTools {...scrolls} />
    </>
  );
}

/** Page `id` as commit `sha` left it, marked as old, with the way back to today's. */
export function VersionView({ client, caps, id, sha, navigate, onSettled, target, onTargetSettled }: ViewProps & Scrolls & { caps: Capabilities | null; sha: string }) {
  const call = useCall(() => client.call<HistoryVersion>("ui_history", { id, at: sha }), `version:${id}:${sha}`);
  const versions = useVersions(client, id);
  useSettled(id, call, call.data ? titleOf(call.data.version) : null, onSettled);
  const at = versions.findIndex((c) => c.sha === sha);
  const newest = versions[0];
  const step = (c: HistoryEntry | undefined, label: string) =>
    c && (
      <Link href={versionHref(id, c.sha)} navigate={navigate}>
        {label}
      </Link>
    );
  return (
    <article class="dw-page dw-version">
      <div class="dw-note dw-old" role="note">
        {call.data ? (
          <p>
            <strong>{at === 0 ? "The newest version in this page's history" : "An old version of this page"}</strong>, from{" "}
            <span class="dw-num">{call.data.commit.date}</span> {whoMade(call.data.commit, "by ")} <code>{sha.slice(0, 7)}</code>
          </p>
        ) : (
          <p>
            A version of this page, <code>{sha.slice(0, 7)}</code>
          </p>
        )}
        <nav class="dw-old-nav" aria-label="Versions">
          <BackToPage id={id} navigate={navigate} />
          {at > 0 && newest && (
            <Link href={compareHref(id, sha, newest.sha)} navigate={navigate}>
              Compare with the newest
            </Link>
          )}
          {at >= 0 && step(versions[at + 1], "Older")}
          {at > 0 && step(versions[at - 1], "Newer")}
        </nav>
        {/* By what it would change, not by its place in the list: the newest is what undoes an uncommitted edit. */}
        {newest && call.data?.now && !call.data.same && "body" in call.data.version && (
          <RestoreForm key={call.data.commit.sha} client={client} caps={caps} id={id} sha={call.data.commit.sha} newest={newest.sha} data={call.data} now={call.data.now} navigate={navigate} />
        )}
      </div>
      {/* By the version drawn, not the one asked for: one being left is drawn once more, and would take the next one's target. */}
      <Loaded call={call}>{(data) => <VersionText data={data} navigate={navigate} target={target?.page === versionTarget(id, data.commit.sha) ? target : null} onTargetSettled={onTargetSettled} />}</Loaded>
    </article>
  );
}

/** The versions as a menu, `value` in it even where the list hasn't loaded or doesn't hold it. */
function VersionMenu({ label, value, versions, onPick }: { label: string; value: string; versions: readonly HistoryEntry[]; onPick: (sha: string) => void }) {
  return (
    <label>
      {label}{" "}
      <select value={value} onChange={(e) => onPick(e.currentTarget.value)}>
        {!versions.some((c) => c.sha === value) && <option value={value}>{value.slice(0, 7)}</option>}
        {versions.map((c) => (
          <option key={c.sha} value={c.sha}>
            {[c.date, whoMade(c), c.sha.slice(0, 7)].filter(Boolean).join(" \u00B7 ")}
          </option>
        ))}
      </select>
    </label>
  );
}

const titleOf = (s: HistorySide): string | null => ("title" in s ? s.title : null);
/** What the page is called, by the later version that says; null where neither side is shown. */
const titleIn = (c: HistoryCompared): string | null => titleOf(c.after) ?? titleOf(c.before);

const comparedNote = (s: HistorySide, which: "before" | "after"): string | null => {
  const name = which === "before" ? "first" : "second";
  if ("absent" in s) return `The ${name} change removed the page, so there's no text on that side.`;
  return "withheld" in s ? `The ${name} version isn't shown here.` : null;
};

/**
 * Page `id` as `from` left it against as `to` did, each picked from its history. Picking goes to
 * the pair's own URL by `replace`: Back leaves the view, rather than undoing each pick.
 */
export function CompareView({ client, id, from, to, navigate, replace, onSettled }: ViewProps & { from: string; to: string; replace: Navigate }) {
  const call = useCall(() => client.call<HistoryCompared>("ui_history", { id, from, commit: to }), `compare:${id}:${from}:${to}`);
  const versions = useVersions(client, id);
  const title = call.data ? titleIn(call.data) : null;
  useSettled(id, call, title, onSettled);
  const pick = (a: string, b: string) => replace(compareHref(id, a, b));
  const date = (sha: string): ComponentChildren => versions.find((c) => c.sha === sha)?.date ?? <code>{sha.slice(0, 7)}</code>;
  return (
    <div class="dw-compare">
      <h1>Compare versions</h1>
      <p class="dw-sub">
        {title && `${title} \u00B7 `}
        <BackToPage id={id} navigate={navigate} />
      </p>
      <div class="dw-compare-pick">
        <VersionMenu label="From" value={from} versions={versions} onPick={(sha) => pick(sha, to)} />
        <VersionMenu label="To" value={to} versions={versions} onPick={(sha) => pick(from, sha)} />
      </div>
      <Loaded call={call}>
        {(data) => (from === to ? <p class="dw-muted">Both are the same version.</p> : <ChangeView change={data} title={<>{date(from)} to {date(to)}</>} note={comparedNote} />)}
      </Loaded>
    </div>
  );
}
