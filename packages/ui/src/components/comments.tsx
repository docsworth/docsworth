import type { ComponentChildren, TargetedKeyboardEvent, TargetedMouseEvent } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { parseGfm } from "../../../../src/core/gfm.js";
import { markMentions, mentionsIn } from "../../../../src/core/mentions.js";
import { stripBase } from "../base.js";
import { DocsworthError, type DocsworthClient } from "../client.js";
import { draftKey, keepAlive, tabDrafts } from "../drafts.js";
import { renderDocument } from "../markdown.js";
import { pressed, shortcutAria, shortcutLabel } from "../shortcuts.js";
import { matches, TOUCH } from "../touch.js";
import { type Words, wordsAt } from "../../../../src/core/comment-words.js";
import type { Capabilities, CommentThread, CommentWrite, Followed, PageComment, PageComments } from "../types.js";
import { isWriting, Link, type Navigate } from "./basics.js";
import { WriteError } from "./start-again.js";
import { ChooseWords, goTo, SelectionButton, stepWords, useClickedWords, useDrawnText, useHighlights, usePlaces, useShortcut } from "./comment-words.js";
import { canReportProblem, writeBlocked } from "./forms.js";
import { useMentionBox } from "./mention-box.js";
import type { Problems } from "./problems.js";
import { versionHref } from "./rail.js";

// A page's comments, under it in the web app (ui_comments, ui_comment). The server decides who sees
// each and what each person may do, and checks it again at every write; this shows what it says.
// A comment is someone else's text, so it goes through the page's safe renderer, with no images,
// diagrams or heading ids.

/** The most characters a comment holds, as the server counts them (src/core/comments.ts). */
const COMMENT_MAX = 4000;
/** Asked again after these many ms while the server is still fetching the comments branch, the last over and over: the server gives a fetch up after a minute. */
const CHECK_AGAIN = [1500, 3000, 6000, 12_000];

const pad = (n: number) => String(n).padStart(2, "0");
/** `2026-11-02 14:05`, the reader's own time. */
function when(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export const Time = ({ at }: { at: string }) => (
  <time class="dw-num" dateTime={at}>
    {when(at)}
  </time>
);

/** The text an edit began from, and its thread's `seen` while that was still the text. */
interface Began {
  text: string;
  seen: string;
}

/** Words of the page someone chose: `choice` tells them from the same ones chosen again. */
interface Chosen extends Words {
  choice: number;
}

/** What a box holds that isn't sent: its text, what an edit's began `from`, the words of the page it's `on`, and whether it reports a `problem`. */
interface Unsent {
  text?: string | null;
  from?: Began;
  on?: Chosen | null;
  problem?: boolean;
}

/**
 * What someone typed and hasn't sent, kept in this tab as an edit is, so neither leaving the page nor a
 * reload loses it. Only for the MCP session it was typed in: it may be pasted from what that one read,
 * and another holds none of its taint. Another's is dropped, for a mark that says what was `lost`.
 */
const typed = {
  /** What's kept for `key`, of this session's; null where there's none, or it's another's. */
  read(client: DocsworthClient, key: string): (Unsent & { lost?: "typed" | "chosen" }) | null {
    const raw = tabDrafts()?.getItem(draftKey(`comment:${key}`));
    if (!raw) return null;
    const kept = JSON.parse(raw) as Unsent & { session?: string | null; lost?: "typed" | "chosen" };
    if (kept.lost) return { lost: kept.lost };
    const session = client.sessionId;
    return session !== null && kept.session === session ? kept : { lost: kept.text || !kept.on ? "typed" : "chosen" };
  },
  get(client: DocsworthClient, key: string): { text: string | null; from?: Began; on: Chosen | null; problem: boolean; lost?: "typed" | "chosen" } {
    try {
      const kept = typed.read(client, key);
      if (kept?.lost) tabDrafts()?.setItem(draftKey(`comment:${key}`), JSON.stringify({ lost: kept.lost }));
      return { text: kept?.text ?? null, from: kept?.from, on: kept?.on ?? null, problem: kept?.problem === true, lost: kept?.lost };
    } catch {
      return { text: null, on: null, problem: false };
    }
  },
  /** `change` to what's kept for `key`: the rest of it stays. */
  set(client: DocsworthClient, key: string, change: Unsent) {
    try {
      const { lost: _, ...was } = typed.read(client, key) ?? {};
      const now = { ...was, ...change, session: client.sessionId };
      if (now.text || now.on) tabDrafts()?.setItem(draftKey(`comment:${key}`), JSON.stringify(now));
      else tabDrafts()?.removeItem(draftKey(`comment:${key}`));
    } catch {
      /* storage blocked or full: it isn't kept */
    }
  },
  /**
   * `what` has been sent: it goes, but not what's been put there since, here or by a view opened after this
   * one. The words stay for a newer text too: without them it would be a comment on the whole page.
   */
  sent(client: DocsworthClient, key: string, what: Unsent) {
    const kept = typed.get(client, key);
    const same = (k: "text" | "on") => JSON.stringify(kept[k]) === JSON.stringify(what[k]);
    const text = same("text") ? null : kept.text;
    typed.set(client, key, { text, ...(text === null && same("on") ? { on: null } : {}) });
  },
};

function CommentText({ text, path, links, navigate }: { text: string; path: string; links: ReadonlyMap<string, string>; navigate: Navigate }) {
  const html = useMemo(() => renderDocument(markMentions(parseGfm(text)), { pagePath: path, pageIds: links }), [text, path, links]);
  // As the page's own links go: routed here, not by loading the app again.
  const onClick = (e: TargetedMouseEvent<HTMLDivElement>) => {
    const href = (e.target as Element | null)?.closest?.("a")?.getAttribute("href");
    if (!href || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (!stripBase(href).startsWith("/p/") && !href.startsWith("#")) return;
    e.preventDefault();
    navigate(href);
  };
  return <div class="dw-prose" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

/**
 * Once a change has drawn, focus goes to `to` if what had it went away with the change (a button
 * whose thread moved, a box that closed): a keyboard goes on from there, not from the page's top.
 */
export const refocus = (to: () => HTMLElement | null | undefined) =>
  setTimeout(() => {
    const on = document.activeElement;
    if (!on || on === document.body) to()?.focus({ preventScroll: true });
  });

/** What to say instead when the session has ended: the text can't be sent from here, nor restored after. */
const ENDED = "This tab's session with the server has ended, so this can't be sent from here, and a reload won't restore it. Copy it first, then reload.";

/**
 * A box for a comment's text. `keep` is where this tab keeps what's typed; whatever's refused stays in
 * it. `onSend` calls `sent` as soon as it's written, before anything is drawn from it: a thread it
 * moves is drawn anew, and would find the text kept as if it hadn't gone. What's typed is kept with the
 * words it's `on`, as shown `above` it, and as the `problem` it reports: a send under way may have cleared them. It `waits` while those
 * aren't settled, and each change of `aim` puts the focus in it. `people`: who it suggests after an `@`;
 * null in local mode, whose folder has one person.
 */
function CommentBox(props: { client: DocsworthClient; people: readonly string[] | null; label: string; keep: string; initial?: string; from?: Began; send: string; focus?: boolean; aim?: number; on?: Chosen | null; problem?: boolean; above?: ComponentChildren; waits?: boolean; onSend: (text: string, sent: () => void) => Promise<unknown>; onCancel?: () => void; children?: ComponentChildren }) {
  const { client, initial = "" } = props;
  const [kept] = useState(() => typed.get(client, props.keep));
  const [text, setText] = useState(kept.text ?? initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const suggest = useMentionBox(box, props.people ?? [], COMMENT_MAX, busy);
  // The same whoever it is, so it says nothing of them.
  const names = props.people !== null && mentionsIn(text).size > 0;
  // As it's drawn, not after: what's typed next goes in it.
  useLayoutEffect(() => {
    if (props.focus) box.current?.focus();
    if (kept.lost) typed.set(client, props.keep, {}); // said once
  }, []);
  useLayoutEffect(() => {
    if (!props.aim) return;
    box.current?.focus();
    // An iPhone sometimes brings up the keyboard and not the box, until something is typed.
    if (matches(TOUCH)) box.current?.scrollIntoView({ block: "start" });
  }, [props.aim]);
  const unsent = text.trim() !== "" && text !== initial;
  // Its session stays alive meanwhile, as an edit's does: it's restorable only in it.
  useEffect(() => (unsent ? keepAlive(() => client.ping()) : undefined), [unsent]);
  const ready = unsent && !busy && !props.waits;
  const send = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await props.onSend(text, () => typed.sent(client, props.keep, { text }));
      setText("");
    } catch (err) {
      setError(err instanceof DocsworthError && err.code === "session_expired" ? new Error(ENDED) : err);
      refocus(() => box.current);
    } finally {
      setBusy(false);
    }
  };
  const onKeyDown = (e: TargetedKeyboardEvent<HTMLTextAreaElement>) => {
    if (suggest.onKeyDown(e)) return;
    if (!pressed("send", e)) return;
    e.preventDefault();
    void send();
  };
  return (
    <form
      class="dw-comment-box"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {props.above}
      <div class="dw-mention-box">
        <textarea
          ref={box}
          aria-label={props.label}
          placeholder={props.label}
          rows={3}
          maxLength={COMMENT_MAX}
          value={text}
          readOnly={busy}
          onInput={(e) => {
            setText(e.currentTarget.value);
            typed.set(client, props.keep, { text: e.currentTarget.value === initial ? null : e.currentTarget.value, from: props.from, on: props.on, problem: props.problem });
            suggest.onInput();
          }}
          onBlur={suggest.onBlur}
          onKeyDown={onKeyDown}
          {...suggest.attrs}
        />
        {suggest.list}
      </div>
      {names && (
        <p class="dw-hint" role="status">
          They'll see this if they can see the page.
        </p>
      )}
      {kept.lost && <p class="dw-hint">What you'd {kept.lost} here can't be restored: this tab's session with the server has ended since.</p>}
      {props.children}
      {error ? <WriteError error={error} /> : null}
      <div class="dw-comment-acts">
        <button type="submit" class="dw-comment-send" disabled={!ready}>
          {busy ? "Sending…" : props.send}
        </button>
        {props.onCancel && (
          <button
            type="button"
            class="dw-linklike"
            disabled={busy}
            onClick={() => {
              typed.set(client, props.keep, { text: null });
              props.onCancel!();
            }}
          >
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

/** Ends a hold, once: the comments are asked for again, unless `sent`, when the write that follows does. */
type Release = (sent?: true) => void;

/** Hold comment `id` while `on`. What it returns ends that as soon as what was typed is sent: its thread may move then. */
function useHold(s: Shared, id: string, on: boolean): () => void {
  const release = useRef<Release | undefined>(undefined);
  useEffect(() => {
    if (!on) return;
    const end = (release.current = s.hold(id));
    return () => end();
  }, [on]);
  return () => release.current?.(true);
}

/** What each comment needs of the section. */
interface Shared {
  client: DocsworthClient;
  id: string;
  path: string;
  links: ReadonlyMap<string, string>;
  navigate: Navigate;
  local: boolean;
  /** Who a box suggests after an `@`. */
  people: readonly string[] | null;
  /** The person may write comments here. */
  can: boolean;
  /** One change, `sent` once it's written, then the comments as they are after it. */
  write: (args: Record<string, unknown>, sent?: () => void) => Promise<void>;
  /** A form is open on comment `id`, until the function it returns is called: meanwhile no answer takes that comment away from under it, or moves its thread. */
  hold: (id: string) => Release;
  /** `refocus` to comment `id`, or to the section where it isn't shown now. */
  back: (id: string) => void;
  /** Goes to the words thread `id` is on, where the page as it's drawn has them. */
  toWords: (id: string) => (() => void) | undefined;
}

/** Words of the page, quoted: a button that goes to them, where there's somewhere to `go`. */
function Quote({ words, go }: { words: string; go?: () => void }) {
  return go ? (
    <button type="button" class="dw-comment-quote" title="Go to these words in the page" onClick={go}>
      {words}
    </button>
  ) : (
    <blockquote class="dw-comment-quote">{words}</blockquote>
  );
}

/** `problem`: the thread it's the first of, where that reports one. */
function Comment({ c, seen, s, problem, children }: { c: PageComment; seen: string; s: Shared; problem?: CommentThread; children?: ComponentChildren }) {
  const [asked, setMode] = useState<"read" | "edit" | "delete">("read");
  const mode = asked === "delete" && c.deleted ? "read" : asked; // someone else did
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // A question about deleting it too: a refusal is said where it was asked, not lost with the thread
  // someone else resolved meanwhile, which would look like a comment taken back.
  const letGo = useHold(s, c.id, mode !== "read");
  const keep = `${s.id}:edit:${c.id}`;
  // The author's other tab may change it during an edit, or before one left here is come back to.
  // That's shown over the box, and refused once (`told`), not written over.
  const began = useRef<Began>({ text: c.text ?? "", seen });
  const told = useRef(false);
  const changed = mode === "edit" && c.text !== began.current.text;
  if (!changed) began.current.seen = seen;
  const change = (to: typeof mode) => {
    if (to === "edit") {
      began.current = typed.get(s.client, keep).from ?? { text: c.text ?? "", seen };
      told.current = false;
    }
    setError(null);
    setMode(to);
    s.back(c.id);
  };
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await s.write({ action: "delete", comment: c.id, seen }, letGo);
      setMode("read"); // still here where it had replies: as deleted
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
      s.back(c.id);
    }
  };
  return (
    <div class="dw-comment" data-comment={c.id} data-mark={c.mine ? undefined : c.mark} tabIndex={-1}>
      <p class="dw-comment-head">
        {problem && (
          <>
            <span class={problem.open ? "dw-badge warn" : "dw-badge"}>Problem</span>{" "}
          </>
        )}
        <b>{c.by}</b> <Time at={c.at} />
        {problem?.agent && " · written by an agent"}
        {c.edited && (
          <>
            {" "}
            · edited <Time at={c.edited} />
          </>
        )}
      </p>
      {mode === "edit" ? (
        // Whatever became of it meanwhile: what's typed is only here.
        <>
          {changed && (
            <div class="dw-note">
              {c.deleted ? (
                "It was deleted since you began."
              ) : c.text === null ? (
                "It names a page you can't see now."
              ) : (
                <>
                  It was edited since you began, and now says:
                  <CommentText text={c.text} path={s.path} links={s.links} navigate={s.navigate} />
                </>
              )}
            </div>
          )}
          <CommentBox
            client={s.client}
            people={s.people}
            label="Edit your comment"
            keep={keep}
            initial={c.text ?? ""}
            from={began.current}
            send="Save"
            focus
            onSend={async (text, sent) => {
              try {
                await s.write({ action: "edit", comment: c.id, seen: told.current ? seen : began.current.seen, text }, () => (sent(), letGo()));
              } catch (err) {
                told.current = true;
                throw err;
              }
              change("read");
            }}
            onCancel={() => change("read")}
          />
        </>
      ) : c.deleted ? (
        <p class="dw-muted">This comment was deleted.</p>
      ) : c.text === null ? (
        <p class="dw-muted">This comment names a page you can't see.</p>
      ) : (
        <CommentText text={c.text} path={s.path} links={s.links} navigate={s.navigate} />
      )}
      {mode === "delete" && (
        <div class="dw-note" role="group" aria-label="Delete this comment">
          Delete this comment? {!s.local && "Its text stays in the git history of the branch comments are kept on. "}
          <div class="dw-comment-acts">
            <button type="button" class="dw-comment-send" disabled={busy} onClick={() => void remove()}>
              {busy ? "Deleting…" : "Delete it"}
            </button>
            <button type="button" class="dw-linklike" disabled={busy} onClick={() => change("read")}>
              Keep it
            </button>
          </div>
        </div>
      )}
      {error ? <WriteError error={error} /> : null}
      {mode === "read" && (
        <div class="dw-comment-acts">
          {children}
          {s.can && c.can_edit && (
            <button type="button" class="dw-linklike" onClick={() => change("edit")}>
              Edit
            </button>
          )}
          {s.can && c.can_delete && (
            <button type="button" class="dw-linklike" onClick={() => change("delete")}>
              Delete
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function Thread({ t, s }: { t: CommentThread; s: Shared }) {
  const keep = `${s.id}:reply:${t.id}`;
  // Open from the start where this tab kept a reply, and then without taking focus: nobody asked.
  const [replying, setReplying] = useState(() => typed.get(s.client, keep).text !== null);
  const asked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const reply = (open: boolean) => {
    asked.current = open;
    setReplying(open);
    s.back(t.id);
  };
  const letGo = useHold(s, t.id, replying);
  const settle = async () => {
    setBusy(true);
    setError(null);
    try {
      await s.write({ action: t.open ? "resolve" : "reopen", comment: t.id, seen: t.seen });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
      s.back(t.id);
    }
  };
  return (
    <li class={t.open ? "dw-thread" : "dw-thread dw-thread-resolved"}>
      {t.resolved && (
        <p class="dw-comment-head">
          Resolved by {t.resolved.by} <Time at={t.resolved.at} />
        </p>
      )}
      {t.on &&
        ("words" in t.on ? (
          <Quote words={t.on.words} go={s.toWords(t.id)} />
        ) : (
          <p class="dw-comment-gone">
            On text that isn't on the page now
            {t.on.at && (
              <>
                {" · "}
                <Link href={versionHref(s.id, t.on.at)} navigate={s.navigate}>
                  the page as it was
                </Link>
              </>
            )}
          </p>
        ))}
      <Comment c={t} seen={t.seen} s={s} problem={t.problem && t}>
        {s.can && (
          <>
            {!replying && (
              <button type="button" class="dw-linklike" onClick={() => reply(true)}>
                Reply
              </button>
            )}
            {!t.locked && (
              <button type="button" class="dw-linklike" disabled={busy} onClick={() => void settle()}>
                {t.open ? "Resolve" : "Reopen"}
              </button>
            )}
          </>
        )}
      </Comment>
      {error ? <WriteError error={error} /> : null}
      {t.replies.length > 0 && (
        <ul class="dw-replies">
          {t.replies.map((c) => (
            <li key={c.id}>
              <Comment c={c} seen={t.seen} s={s} />
            </li>
          ))}
        </ul>
      )}
      {replying && s.can && (
        <CommentBox
          client={s.client}
          people={s.people}
          label={`Reply to ${t.by}…`}
          keep={keep}
          send="Reply"
          focus={asked.current}
          onSend={async (text, sent) => {
            await s.write({ action: "add", reply_to: t.id, text }, () => (sent(), letGo()));
            reply(false);
          }}
          onCancel={() => reply(false)}
        />
      )}
    </li>
  );
}

/** The comments as they're drawn: each thread in the list of the open ones or of the resolved. */
type Drawn = Omit<PageComments, "threads"> & { threads: (CommentThread & { among: "open" | "resolved" })[] };

/**
 * `now`, but a thread with a comment someone here has a form open on stays in the list it's in,
 * whoever resolves it, and where that comment has gone, as it `was`: until they send or cancel. Not
 * one gone because they deleted it (`taken`), or its words would stay on show to them.
 */
function keeping(now: PageComments, was: Drawn | null, held: ReadonlySet<{ id: string }>, taken: ReadonlySet<string>): Drawn {
  const ids = (t: CommentThread) => [t.id, ...t.replies.map((c) => c.id)];
  const there = new Set(now.threads.flatMap(ids));
  const holding = new Set([...held].map((h) => h.id));
  const before = (was?.threads ?? []).filter((t) => ids(t).some((id) => holding.has(id)));
  const threads = now.threads.map((t): Drawn["threads"][number] => ({ ...t, among: before.find((b) => b.id === t.id)?.among ?? (t.open ? "open" : "resolved") }));
  for (const t of before) {
    if (!ids(t).some((id) => holding.has(id) && !there.has(id)) || [t, ...t.replies].some((c) => taken.has(c.id) && !c.deleted)) continue;
    const at = threads.findIndex((n) => n.id === t.id);
    if (at < 0) threads.splice(was!.threads.indexOf(t), 0, t); // where it was
    else threads[at] = t;
  }
  return { ...now, threads, links: { ...was?.links, ...now.links } };
}

/** A login a mention can name; a local name may be anything. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
/** Who wrote what's shown of the page's comments, the last to first, but the person themself. */
function writers(threads: readonly CommentThread[]): string[] {
  const all = threads.flatMap((t) => [t, ...t.replies]).filter((c) => !c.mine && LOGIN.test(c.by));
  return [...new Set(all.sort((a, b) => b.at.localeCompare(a.at)).map((c) => c.by))];
}

/** How much of the window's edges a comment on screen is clear of: the header, and enough of it to read. */
const CLEAR = 60;
/**
 * Tells `onSeen` the marks of others' comments in `section` once they've been on screen: not when the page is
 * opened, whose comments are at its end. Where the browser can't tell, when they're drawn. With no `onSeen`
 * yet (who's connected isn't known), they're looked for once there is one.
 */
function useSeen(section: { current: HTMLElement | null }, onSeen: ((marks: string[]) => void) | undefined, drawn: readonly unknown[]) {
  const tell = useRef(onSeen);
  tell.current = onSeen;
  useEffect(() => {
    const all = [...(section.current?.querySelectorAll<HTMLElement>("[data-mark]") ?? [])];
    if (!all.length || !tell.current) return;
    const saw = (els: Element[]) => els.length && tell.current?.(els.map((el) => (el as HTMLElement).dataset.mark!));
    if (typeof IntersectionObserver === "undefined") return void saw(all);
    const watch = new IntersectionObserver(
      (entries) => {
        const on = entries.filter((e) => e.isIntersecting).map((e) => e.target);
        for (const el of on) watch.unobserve(el);
        saw(on);
      },
      { rootMargin: `-${CLEAR}px 0px -${CLEAR}px 0px` },
    );
    for (const el of all) watch.observe(el);
    return () => watch.disconnect();
  }, drawn);
}

const plural = (n: number, one: string, more: string) => (n === 1 ? one : more);

/**
 * Page `id`'s comments. `onOpen` is told how many threads are open, of those shown. `page` is the page above
 * them, a new object each time it's asked for, and `drawn` it as it's drawn, a new one each time: for
 * comments on its words. `to`: a comment to go to, `key` new each time it's asked for. `onSeen` is told the
 * marks of comments as they come on screen. `report`: a problem to report, with the page or with a `step` of it as
 * it's drawn, `key` new each time. `onProblems` is told of the open reports shown, null where there's none.
 */
export function Comments(props: { client: DocsworthClient; caps: Capabilities | null; id: string; navigate: Navigate; onOpen?: (open: number) => void; page?: { version?: string }; drawn?: { root: HTMLElement } | null; to?: { comment: string; key: number } | null; onSeen?: (marks: string[]) => void; report?: { step: Element | null; key: number } | null; /** Who followed the page, as each answer has it. */ onFollowed?: (f: Followed | null) => void; /** Asks for it all again, at each new number. */ again?: number; onProblems?: (problems: Problems | null) => void }) {
  const { client, caps, id, navigate, onOpen, page, drawn = null, to = null } = props;
  const version = page?.version;
  const [data, setData] = useState<Drawn | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [resolvedShown, setResolvedShown] = useState(false);
  // The rest are a team's, or name a team's pages: asked for only by the click, since the server
  // then counts this tab as having read them.
  const all = useRef(false);
  const held = useRef(new Set<{ id: string }>());
  const taken = useRef(new Set<string>());
  const gone = useRef(false);
  const section = useRef<HTMLElement>(null);
  const back = (to?: string) => refocus(() => [...(section.current?.querySelectorAll<HTMLElement>("[data-comment]") ?? [])].find((el) => el.dataset.comment === to) ?? section.current);
  // The latest asked wins: an answer from before a write mustn't take the write's away.
  const turn = useRef(0);
  const later = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const failed = (err: unknown) => {
    if (!gone.current) setError(err);
  };
  const load = async (again = 0): Promise<void> => {
    const mine = ++turn.current;
    const old = () => gone.current || mine !== turn.current;
    const answer = await client.call<PageComments>("ui_comments", { id, ...(all.current ? { all: true } : {}) }).catch((err: unknown) => {
      if (old()) return null;
      throw err;
    });
    if (!answer || old()) return;
    setError(null);
    setData((was) => keeping(answer, was, held.current, taken.current));
    // Whoever asked, a fetch still running is asked after until it's over.
    clearTimeout(later.current);
    if (answer.checking) later.current = setTimeout(() => void load(again + 1).catch(failed), CHECK_AGAIN[Math.min(again, CHECK_AGAIN.length - 1)]);
  };
  useEffect(() => {
    load().catch(failed);
    return () => {
      gone.current = true;
      clearTimeout(later.current);
    };
  }, []);
  // The page was asked for again where it is: the words threads are on may have gone from what this reader
  // is shown of it, or come back.
  const read = useRef(page);
  useEffect(() => {
    if (read.current === page) return;
    read.current = page;
    load().catch(failed);
  }, [page]);
  const open = data?.threads.filter((t) => t.among === "open") ?? [];
  const resolved = data?.threads.filter((t) => t.among === "resolved") ?? [];
  const count = data?.threads.filter((t) => t.open).length ?? 0;
  useEffect(() => {
    if (data) onOpen?.(count);
  }, [data]);
  const links = useMemo(() => new Map(Object.entries(data?.links ?? {})), [data]);
  const writing = useMemo(() => writers(data?.threads ?? []), [data]);
  useSeen(section, props.onSeen, [data, resolvedShown, !props.onSeen]);
  const blocked = writeBlocked(caps, "ui_comment");
  const local = caps?.mode === "local";
  const people = local ? null : writing;
  const write = async (args: Record<string, unknown>, sent?: () => void) => {
    try {
      await client.call<CommentWrite>("ui_comment", { id, ...args });
    } catch (err) {
      // It may have changed since it was shown: what's here now, under the refusal.
      await load().catch(() => null);
      throw err;
    }
    sent?.();
    if (args.action === "delete") taken.current.add(String(args.comment));
    // Written, whether or not the list can be asked again.
    await load().catch(failed);
  };
  // The words of the page the box is on, kept with its text. They're looked for in the page as it is
  // now, whatever has become of it since: where they aren't, nothing's sent till the person says what
  // to do. They never become a comment on the whole page by themselves.
  const [on, setOn] = useState<Chosen | null>(() => typed.get(client, id).on);
  // Whether it reports a problem with the page, kept as they are. An older server knows of no such thing, and doesn't list the tool.
  const canReport = canReportProblem(caps);
  const [marked, setMarked] = useState(() => typed.get(client, id).problem);
  const problem = marked && canReport;
  /** Each goes up as it's chosen: what's chosen while a comment is on its way isn't cleared with it, and the other is. */
  const chosen = useRef({ words: 0, problem: 0 });
  const [aim, setAim] = useState(0);
  const [choosing, setChoosing] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const mark = (problem: boolean) => {
    typed.set(client, id, { problem });
    chosen.current.problem++;
    setMarked(problem);
  };
  // Kept for this session alone, as what's typed is, so it's kept alive for them too.
  useEffect(() => (on ? keepAlive(() => client.ping()) : undefined), [on !== null]);
  const choose = (words: Words | null) => {
    getSelection()?.removeAllRanges(); // Firefox keeps it when the box takes focus, and the button with it
    const next = words && { ...words, choice: Math.random() };
    typed.set(client, id, { on: next });
    chosen.current.words++;
    setOn(next);
    setChoosing(false);
    setAim((n) => n + 1);
  };
  const text = useDrawnText(drawn, on !== null || choosing || data?.threads.some((t) => t.on && "words" in t.on) === true);
  const { places, here } = usePlaces(text, data?.threads, on);
  useHighlights(text, open.flatMap((t) => (t.open ? [places.get(t.id)] : [])), here);
  const canChoose = !blocked && drawn !== null && version !== undefined;
  useShortcut(canChoose ? drawn : null, choose, () => {
    setChoosing(true);
    section.current?.querySelector<HTMLElement>(".dw-choose-words input")?.focus(); // open already
  });
  // "Report a problem", or "Didn't work" beside a step: the box, marked, on that step's words where it can be. One
  // for the page leaves text already written where it is.
  const { report } = props;
  useLayoutEffect(() => {
    if (!report || !canReport) return;
    mark(true);
    if (report.step) choose(canChoose ? stepWords(drawn.root, report.step) : null);
    else if (typed.get(client, id).text) setAim((n) => n + 1);
    else choose(null);
  }, [report?.key]);
  const problems = data?.threads.filter((t) => t.open && t.problem) ?? [];
  // As they're drawn, not after: Resolve beside Verify looks then for where the keyboard goes on from.
  useLayoutEffect(() => {
    if (data) props.onProblems?.(problems.length ? { open: problems, resolve: blocked ? undefined : (t) => write({ action: "resolve", comment: t.id, seen: t.seen }) } : null);
  }, [data, blocked]);
  useLayoutEffect(() => {
    if (data) props.onFollowed?.(data.followed ?? null);
  }, [data]);
  // Asked again once they've said that they followed it: an answer on its way from before that is let go (`turn`). As that's drawn,
  // not after: on a slow machine one came in between, and took it off the page until the next.
  useLayoutEffect(() => {
    if (props.again) void load().catch(failed);
  }, [props.again]);
  const send = (body: string, sent: () => void) => {
    const words = on;
    const was = { ...chosen.current };
    const at = here && text ? { version, ...wordsAt(text.page.text, here.start, here.end) } : undefined;
    return write({ action: "add", text: body, ...(at ? { on: at } : {}), ...(problem ? { problem } : {}) }, () => {
      sent();
      typed.sent(client, id, { on: words });
      if (chosen.current.words === was.words) setOn(null);
      if (chosen.current.problem !== was.problem) return;
      typed.set(client, id, { problem: false }); // kept beside anything newer, it would make that one a report too
      setMarked(false);
    });
  };
  const shared: Shared = {
    client,
    id,
    path: data?.path ?? "",
    links,
    navigate,
    local,
    people,
    can: !blocked,
    write,
    hold: (id) => {
      const h = { id };
      held.current.add(h);
      return (sent) => {
        if (held.current.delete(h) && !sent && !gone.current) void load().catch(() => null);
      };
    },
    back,
    toWords: (id) => {
      const place = places.get(id);
      return text && place ? () => goTo(text, place) : undefined;
    },
  };
  const toComment = (thread: string) => {
    const el = [...(section.current?.querySelectorAll<HTMLElement>("[data-comment]") ?? [])].find((c) => c.dataset.comment === thread);
    el?.scrollIntoView({ block: "center" });
    el?.focus({ preventScroll: true });
  };
  // Gone to by a link, with the first answer: the comment, or the section where it isn't shown. From there
  // on to it as it comes, while the server's still fetching comments, unless they've gone on themselves: the
  // focus elsewhere, or scrolled, which moves both the page and the section (a picture coming above moves one).
  // Never out of a box someone has begun to write in meanwhile.
  const went = useRef({ key: 0, waits: false, at: [] as number[] });
  const place = () => [Math.round(scrollY), Math.round(section.current?.getBoundingClientRect().top ?? 0)];
  useLayoutEffect(() => {
    const again = went.current.key === to?.key;
    if (!to || !data || (again && !went.current.waits)) return;
    const t = data.threads.find((t) => t.id === to.comment || t.replies.some((c) => c.id === to.comment));
    const stayed = !again || (document.activeElement === section.current && place().some((n, i) => n === went.current.at[i]));
    if (stayed && t?.among === "resolved" && !resolvedShown) return setResolvedShown(true); // then again, drawn
    went.current = { ...went.current, key: to.key, waits: stayed && !t && data.checking === true };
    if (!stayed || isWriting()) return;
    if (t) return toComment(to.comment);
    if (again) return;
    section.current?.scrollIntoView?.({ block: "start" });
    section.current?.focus({ preventScroll: true });
    went.current.at = place();
  }, [to?.key, data, resolvedShown]);
  useClickedWords(drawn, text, () => open.filter((t) => t.open).flatMap((t) => (places.get(t.id) ? [[t.id, places.get(t.id)!] as const] : [])), toComment);
  return (
    <section ref={section} class="dw-comments" id="dw-comments" aria-label="Comments" tabIndex={-1}>
      <h2>
        Comments{count > 0 && <span class="dw-muted"> {count} open</span>}
      </h2>
      {error ? <WriteError error={error} /> : null}
      {blocked ? (
        caps && <p class="dw-muted">You can't comment here: {blocked}.</p>
      ) : (
        <>
          <CommentBox
            client={client}
            people={people}
            label={problem ? "What did you try, and what happened?" : on ? "Comment on these words…" : "Comment on this page…"}
            keep={id}
            send={problem ? "Report it" : "Comment"}
            aim={aim}
            on={on}
            problem={problem}
            waits={on !== null && !here}
            above={
              on && (
                <div class="dw-comment-on">
                  <Quote words={on.exact} go={text && here ? () => goTo(text, here) : undefined} />
                  {text && !here && (
                    <p class="dw-note" role="status">
                      The page doesn't have these words now, or has them more than once with nothing to tell which. Choose others, or comment on the page.
                    </p>
                  )}
                  <button type="button" class="dw-linklike" onClick={() => choose(null)}>
                    Comment on the page instead
                  </button>
                </div>
              )
            }
            onSend={(body, sent) => send(body, sent).then(() => void back())}
          >
            {canReport && (
              <label class="dw-comment-problem">
                <input type="checkbox" checked={problem} onChange={(e) => mark(e.currentTarget.checked)} /> This reports a problem with the page
              </label>
            )}
            <p class="dw-hint">
              {local ? "Comments are kept in this folder, outside its git history." : `Anyone who can read ${caps?.repo ?? "the repository"} on GitHub can read comments${caps?.takes_guests ? ", and so can guests of a team server on the pages they see" : ""}.`}{" "}
              {problem ? "Agents that read the page are told that a problem is reported, not what you write." : "Docsworth doesn't send them to agents."}
            </p>
          </CommentBox>
          {canChoose &&
            (choosing && text ? (
              <ChooseWords
                drawn={text}
                onChoose={choose}
                onClose={() => {
                  setChoosing(false);
                  refocus(() => opener.current);
                }}
              />
            ) : (
              <button ref={opener} type="button" class="dw-linklike dw-choose-open" aria-keyshortcuts={shortcutAria("words")} title={`${shortcutLabel("words")}, with words of the page selected or none`} onClick={() => setChoosing(true)}>
                Comment on words in the page…
              </button>
            ))}
          {canChoose && <SelectionButton page={drawn!} within={section} onChoose={choose} />}
        </>
      )}
      {data?.unread && !data.checking && <p class="dw-muted">Comments can't be shown: {data.unread}.</p>}
      {data?.checking && !error && <p class="dw-muted">Checking GitHub for newer comments…</p>}
      {data?.failed && (
        <p class="dw-muted">
          GitHub couldn't be asked for newer comments
          {data.fetched_at ? (
            <>
              ; these are from <Time at={data.fetched_at} />
            </>
          ) : null}
          .
        </p>
      )}
      <ul class="dw-threads">
        {open.map((t) => (
          <Thread key={t.id} t={t} s={shared} />
        ))}
      </ul>
      {data && data.others > 0 && (
        <p class="dw-muted">
          {plural(data.others, "1 more comment is for a team you're on, or names its pages.", `${data.others} more comments are for teams you're on, or name their pages.`)}{" "}
          <button
            type="button"
            class="secondary dw-small"
            title="Showing them counts as reading them, so what you write from this tab follows their audiences"
            onClick={() => {
              all.current = true;
              void load()
                .catch(failed)
                .then(() => void back());
            }}
          >
            {plural(data.others, "Show it", "Show them")}
          </button>
        </p>
      )}
      {resolved.length > 0 && (
        <button type="button" class="secondary dw-small" aria-expanded={resolvedShown} onClick={() => setResolvedShown((v) => !v)}>
          {resolvedShown ? "Hide" : "Show"} {resolved.length} resolved
        </button>
      )}
      {resolvedShown && (
        <ul class="dw-threads">
          {resolved.map((t) => (
            <Thread key={t.id} t={t} s={shared} />
          ))}
        </ul>
      )}
    </section>
  );
}
