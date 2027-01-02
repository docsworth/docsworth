import type { TargetedEvent } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { inFull } from "../../../../src/core/from-root.js";
import type { DocsworthClient } from "../client.js";
import { folderHref } from "../folders.js";
import { pageRoute } from "../markdown.js";
import type { Capabilities, MovedFolder, MovePreview } from "../types.js";
import { ErrorNotice, Link, type Navigate } from "./basics.js";
import { NO_REASON, writeBlocked } from "./forms.js";
import { Others } from "./personal.js";
import { StartAgain } from "./start-again.js";

// Moving a folder (ui_move_folder), from its own page: the new path, then what would move and what
// stops it, then the pull request, or, in local mode, the files. What's sent is what was shown: the
// server writes nothing where that has changed, and answers with what would move now. Paths, titles
// and problems are text nodes.

const PR_KIND = { propose: "a change", verify: "a verification", draft: "a new page", move: "a folder's move" } as const;
const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** `onMoved`: the files have moved (local mode), so what's listed elsewhere is out of date. */
export function MoveFolderForm(props: { client: DocsworthClient; caps: Capabilities | null; path: string; navigate: Navigate; onClose: () => void; onMoved?: () => void }) {
  const { client, caps, path, navigate } = props;
  const local = caps?.mode === "local";
  const [here] = useState(() => inFull(caps?.knowledge_root ?? "", path));
  const [to, setTo] = useState(here);
  const [reason, setReason] = useState("");
  const why = local ? NO_REASON : reason.trim();
  const [busy, setBusy] = useState<"look" | "move" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [shown, setShown] = useState<MovePreview | null>(null);
  const [done, setDone] = useState<MovedFolder | null>(null);
  const place = useRef<HTMLInputElement>(null);
  const result = useRef<HTMLDivElement>(null);
  // The button that opened it is gone, and the keyboard's place with it.
  useEffect(() => place.current?.focus(), []);
  // What's asked for now: an answer to a path since changed is dropped.
  const asked = useRef(0);

  const blocked = writeBlocked(caps, "ui_move_folder");
  const wanted = to.trim().replace(/^\/+|\/+$/g, "");

  const call = async (doing: "look" | "move", args: Record<string, unknown>) => {
    const mine = ++asked.current;
    setBusy(doing);
    setError(null);
    try {
      const r = await client.call<MovePreview | MovedFolder>("ui_move_folder", { from: path, ...args });
      if (mine !== asked.current) return;
      if ("preview" in r) setShown(r);
      else {
        setDone(r);
        if (r.applied) props.onMoved?.();
      }
      result.current?.focus();
    } catch (err) {
      if (mine === asked.current) setError(err);
    } finally {
      if (mine === asked.current) setBusy(null);
    }
  };
  /** Whether team pages are named in what's shown: asked for once, it stays so for this path. */
  const all = useRef(false);
  const look = () => void call("look", { to: wanted, ...(all.current ? { all: true } : {}) });
  const submit = (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (blocked || busy) return;
    if (!shown) return look();
    if (shown.ready && !shown.reload && why) void call("move", { to: shown.to, reason: why, seen: shown.seen, ...(all.current ? { all: true } : {}) });
  };

  if (blocked) return <p class="dw-muted">You can't move this folder here: {blocked}.</p>;
  if (done) return <Done done={done} navigate={navigate} />;
  return (
    <form class="dw-form dw-move-folder" onSubmit={submit} aria-label={`Move the folder ${path}`}>
      <label>
        <span>
          New path<span class="dw-muted"> · under the knowledge folder</span>
        </span>
        <input
          ref={place}
          value={to}
          spellcheck={false}
          autocomplete="off"
          disabled={busy === "move"}
          onInput={(e) => {
            setTo(e.currentTarget.value);
            // What's shown was for another path.
            asked.current++;
            all.current = false;
            setBusy(null);
            setShown(null);
            setError(null);
          }}
        />
      </label>
      <div ref={result} class="dw-move-shown" tabIndex={-1} aria-live="polite">
        {shown && <Shown shown={shown} local={local} navigate={navigate} busy={busy !== null} onAll={() => ((all.current = true), look())} />}
      </div>
      <p class="dw-muted">
        Only pages you can see move, with their attachments. Anything else in the folder stays. Links to these pages from pages you can't see will break. If this folder might hold pages you can't see, ask someone who can see
        them to move it.
      </p>
      {shown?.ready && !shown.reload && !local && (
        <label>
          <span>
            Why<span class="dw-muted"> · goes in the PR</span>
          </span>
          <input value={reason} disabled={busy === "move"} onInput={(e) => setReason(e.currentTarget.value)} />
        </label>
      )}
      {error ? <ErrorNotice error={error} /> : null}
      <div>
        {!shown ? (
          <button type="submit" disabled={busy !== null || !wanted || wanted === here}>
            {busy ? "Looking…" : "Show what would move"}
          </button>
        ) : shown.ready && !shown.reload ? (
          <button type="submit" disabled={busy !== null || !why}>
            {local ? (busy === "move" ? "Moving…" : "Move it") : busy === "move" ? "Opening the PR…" : "Propose the move"}
          </button>
        ) : (
          <button type="button" class="secondary" disabled={busy !== null} onClick={look}>
            {busy ? "Looking…" : "Look again"}
          </button>
        )}{" "}
        <button type="button" class="secondary" disabled={busy === "move"} onClick={props.onClose}>
          Not now
        </button>
      </div>
    </form>
  );
}

/** What would move, and what stops it. */
function Shown({ shown: s, local, navigate, busy, onAll }: { shown: MovePreview; local: boolean; navigate: Navigate; busy: boolean; onAll: () => void }) {
  // A reload alone goes on in the same session, with all it has shown.
  const again = useContext(StartAgain);
  const pages = s.pages.length + s.others;
  const linking = s.linking.length + s.linking_others;
  const hidden = s.others + s.linking_others + s.problems_others + (s.owners?.others ?? 0) + (s.prs?.checked ? s.prs.others : 0);
  return (
    <>
      {s.changed && <div class="dw-note">The folder changed since you looked, so nothing was moved. This is what would move now.</div>}
      <p>
        {n(pages, "page")}
        {s.attachments > 0 && ` and ${n(s.attachments, "attachment")}`} would go from <code>{s.from}</code> to <code>{s.to}</code>
        {linking > 0 && `, and links to them would be updated in ${n(linking, "other page")}`}. {local ? "The files move at once, and no page's status changes." : `One pull request, of ${n(s.files, "file")}.`}
        {!local && s.teams.length > 0 && ` Owned by ${s.teams.join(", ")}${s.others + s.linking_others > 0 ? ", and maybe others" : ""}.`}
      </p>
      {s.pages.length > 0 && (
        <details open={s.pages.length <= 10}>
          <summary>The pages that move</summary>
          <ul>
            {s.pages.map((p) => (
              <li key={p.id}>
                <Link href={pageRoute(p.id)} navigate={navigate}>
                  {p.title}
                </Link>{" "}
                <span class="dw-muted">
                  to <code>{p.to}</code>
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {s.linking.length > 0 && (
        <details>
          <summary>The pages whose links are updated</summary>
          <ul>
            {s.linking.map((p) => (
              <li key={p.id}>
                <Link href={pageRoute(p.id)} navigate={navigate}>
                  {p.title}
                </Link>
              </li>
            ))}
          </ul>
        </details>
      )}
      {!s.ready && (
        <div class="dw-note dw-error">
          <p>It can't move yet:</p>
          <ul>
            {s.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
            {s.problems_others > 0 && <li>{n(s.problems_others, "problem")} with a link or a page that's for, or names, a team's pages</li>}
            {s.owners && (
              <li>
                <code>{s.owners.file ?? "CODEOWNERS"}</code> gives {s.owners.pages + s.owners.others === 1 ? "one of these pages" : `${s.owners.pages + s.owners.others} of these pages`} to another team there.
                {s.owners.lines.length > 0 && (
                  <>
                    {" "}
                    Add {s.owners.lines.length === 1 ? "this line" : "these lines"} at the end of it first{s.owners.others > 0 && " (a team's pages here may need more)"}:
                    <pre>{s.owners.lines.join("\n")}</pre>
                  </>
                )}
              </li>
            )}
          </ul>
        </div>
      )}
      <Kept shown={s} />
      {s.prs && !s.prs.checked && <p class="dw-muted">Couldn't check which of these pages have open pull requests: {s.prs.why}</p>}
      {s.prs?.checked && s.prs.list.length > 0 && (
        <div class="dw-note">
          <p>Open pull requests change these pages. Merge or close them first: once the move merges, Docsworth can't add to them, and they may conflict.</p>
          <ul>
            {s.prs.list.map((pr) => (
              <li key={pr.number}>
                {pr.url && /^https:\/\//.test(pr.url) ? (
                  <a href={pr.url} target="_blank" rel="noopener noreferrer">
                    PR #{pr.number}
                  </a>
                ) : (
                  `PR #${pr.number}`
                )}
                , {PR_KIND[pr.kind]}
                {pr.yours && ", yours"}
              </li>
            ))}
          </ul>
        </div>
      )}
      {s.prs?.checked && s.prs.truncated && <p class="dw-muted">More pull requests are open than were looked at.</p>}
      <Others n={busy ? 0 : hidden} one="One thing here isn't listed" many="things here aren't listed" onShow={onAll} />
      {s.reload && (
        <div class="dw-note">
          <p>
            This tab has shown you pages that are for one team, and some of these pages, or the pages that link to them, have other readers. Reload the tab, then move the folder before opening{" "}
            {s.others + s.linking_others > 0 ? "or showing " : ""}a team's page.
          </p>
          <button type="button" class="secondary" onClick={() => (again ? again() : location.reload())}>
            Reload
          </button>
        </div>
      )}
    </>
  );
}

/** What a move leaves as it is, for the person to look for. */
function Kept({ shown: { left } }: { shown: MovePreview }) {
  const { linking, starting } = left.templates;
  const { collections = [], fields = 0 } = left;
  if (!left.links && !linking.length && !starting.length && !collections.length && !fields) return null;
  const names = (xs: string[]) => xs.map((x, i) => [i > 0 && ", ", <code key={x}>{x}</code>]);
  return (
    <div class="dw-note">
      <p>Not updated by the move:</p>
      <ul>
        {left.links > 0 && <li>{n(left.links, "link")} to these pages, or on them, written as HTML or as a whole URL</li>}
        {linking.length > 0 && <li>links in the page templates {names(linking)}, which won't be offered until they're changed</li>}
        {starting.length > 0 && <li>where the page templates {names(starting)} start new pages: still the old folder</li>}
        {collections.length > 0 && (
          <li>
            <code>.knowledge/config.yaml</code>, which names {names(collections)} as a collection: until it names the new folder, its pages' fields aren't shown
          </li>
        )}
        {!collections.length && fields > 0 && <li>{n(fields, "page")} with fields that may not be shown there: they keep them</li>}
      </ul>
    </div>
  );
}

function Done({ done, navigate }: { done: MovedFolder; navigate: Navigate }) {
  const { pages, attachments, linking } = done.moved;
  const what = `${n(pages, "page")}${attachments ? ` and ${n(attachments, "attachment")}` : ""}${linking ? `, with links updated in ${n(linking, "other page")}` : ""}`;
  if (done.applied)
    return (
      <div class="dw-note" role="status">
        Moved {what}.{" "}
        <Link href={folderHref(done.to)} navigate={navigate}>
          Open <code>{done.to}</code>
        </Link>
      </div>
    );
  return (
    <div class="dw-note" role="status">
      Move proposed:{" "}
      <a href={done.pr_url} target="_blank" rel="noopener noreferrer">
        PR #{done.pr_number}
      </a>
      , moving {what}. The pages' owners review it there; nothing moves until they merge it.
    </div>
  );
}
