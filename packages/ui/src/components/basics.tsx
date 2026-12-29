import type { ComponentChildren, TargetedMouseEvent } from "preact";
import { useState } from "preact/hooks";
import { nextTheme, savedTheme, saveTheme, type ThemeChoice } from "../theme.js";
import { appPath } from "../base.js";
import { DocsworthError } from "../client.js";
import type { PageSummary, SlaState, StaleEntry, Tally } from "../types.js";

/** Where an in-app link goes; the host app (web or extension) decides how to show it. */
export type Navigate = (href: string) => void;

/**
 * An anchor with a real href that the host app routes itself (new-tab clicks still work).
 * `current`: the page the reader is on (true), or the place in it ("location"). `label`: its name,
 * where its text says too little on its own (a "+").
 */
export function Link(props: { href: string; navigate: Navigate; children: ComponentChildren; class?: string; current?: boolean | "location"; label?: string }) {
  const onClick = (e: TargetedMouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    props.navigate(props.href);
  };
  return (
    <a href={appPath(props.href)} class={props.class} onClick={onClick} aria-current={props.current === true ? "page" : props.current || undefined} aria-label={props.label} title={props.label}>
      {props.children}
    </a>
  );
}

const SLA: Record<SlaState, [string, string]> = {
  fresh: ["ok", "in review window"],
  due_soon: ["warn", "due soon"],
  overdue: ["bad", "past review date"],
  unverified: ["bad", "never verified"],
};

export function SlaBadge({ state, due }: { state: SlaState; due?: string | null }) {
  const [tone, label] = SLA[state];
  return (
    <span class={`dw-badge ${tone}`} title={due ? `review due ${due}` : undefined}>
      {label}
    </span>
  );
}

export function CitableBadge({ page }: { page: Pick<PageSummary, "citable" | "status"> }) {
  if (page.citable) return <span class="dw-badge ok">citable</span>;
  return <span class="dw-badge warn">{page.status === "canonical" ? "not citable" : page.status}</span>;
}

/** A page's state, type, team and verified date. Without `navigate`, its team is text. */
export function PageMeta({ page, navigate }: { page: PageSummary; navigate?: Navigate }) {
  return (
    <div class="dw-meta">
      <CitableBadge page={page} />
      <SlaBadge state={page.sla_state} due={page.due} />
      <span>{page.type}</span>
      <span>
        owned by{" "}
        {navigate ? (
          <Link href={`/t/${encodeURIComponent(page.owner_team)}`} navigate={navigate}>
            {page.owner_team}
          </Link>
        ) : (
          page.owner_team
        )}
      </span>
      <span class="dw-num">
        verified {page.last_verified}
        {page.changed_since_verified && ", changed since"}
      </span>
    </div>
  );
}

export function Tiles({ items }: { items: { value: number | string; label: string }[] }) {
  return (
    <div class="dw-tiles">
      {items.map((t) => (
        <div class="dw-tile" key={t.label}>
          <b>{t.value}</b>
          <span>{t.label}</span>
        </div>
      ))}
    </div>
  );
}

const pct = (n: number, d: number) => (d === 0 ? 0 : Math.round((100 * n) / d));
const tone = (p: number) => (p >= 90 ? "dw-good" : p >= 70 ? "dw-warn" : "dw-bad");

export function Bar({ value }: { value: number }) {
  return (
    <div class="dw-bar" role="img" aria-label={`${value}%`}>
      <span class={tone(value)} style={{ width: `${Math.min(100, value)}%` }} />
    </div>
  );
}

/** Per team: how many of its visible pages are citable, and what needs a review. */
export function TeamBars({ teams, navigate }: { teams: (Tally & { team: string })[]; navigate: Navigate }) {
  return (
    <div class="dw-scroll">
      <table class="dw-table">
        <thead>
          <tr>
            <th scope="col">Team</th>
            <th scope="col">Pages</th>
            <th scope="col">Citable</th>
            <th scope="col">Overdue</th>
            <th scope="col">Due soon</th>
          </tr>
        </thead>
        <tbody>
          {teams.map((t) => (
            <tr key={t.team}>
              <th scope="row">
                <Link href={`/t/${encodeURIComponent(t.team)}`} navigate={navigate}>
                  {t.team}
                </Link>
              </th>
              <td class="dw-num">{t.pages}</td>
              <td>
                <Bar value={pct(t.citable, t.pages)} />
                <span class="dw-num dw-muted">
                  {t.citable}/{t.pages} · {pct(t.citable, t.pages)}%
                </span>
              </td>
              <td class="dw-num">{t.overdue}</td>
              <td class="dw-num">{t.due_soon}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** `others`: it leaves some out, which the host says beside it. */
export function StaleTable({ entries, others, navigate }: { entries: StaleEntry[]; others?: boolean; navigate: Navigate }) {
  if (entries.length === 0) return <p class="dw-muted">{others ? "No internal page" : "Nothing"} is past its review date, or changed since it was verified.</p>;
  return (
    <div class="dw-scroll">
      <table class="dw-table">
        <thead>
          <tr>
            <th scope="col">Page</th>
            <th scope="col">Team</th>
            <th scope="col">Why</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((s) => (
            <tr key={s.id}>
              <td>
                <Link href={`/p/${encodeURIComponent(s.id)}`} navigate={navigate}>
                  {s.title}
                </Link>
              </td>
              <td>{s.owner_team}</td>
              <td class="dw-muted">{s.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A page's description: one line of text, whose `code` alone is drawn as code. Every piece is a text node. */
export function Description({ text }: { text: string }) {
  // Split by a group, so every second piece is what stood between backticks.
  return <p>{text.split(/`([^`]+)`/).map((piece, i) => (i % 2 ? <code key={i}>{piece}</code> : piece))}</p>;
}

/** Whether the focus is somewhere to write or choose: nothing that arrives by itself may take it from there. */
export const isWriting = () => Boolean(document.activeElement?.closest("input, textarea, select, [contenteditable]"));

export function ErrorNotice({ error }: { error: unknown }) {
  const message = error instanceof DocsworthError || error instanceof Error ? error.message : String(error);
  return (
    <div class="dw-note dw-error" role="alert">
      {message}
    </div>
  );
}

const THEME_WORD: Record<ThemeChoice, string> = { system: "System", light: "Light", dark: "Dark" };
const THEME_LABEL: Record<ThemeChoice, string> = { system: "System theme", light: "Light theme", dark: "Dark theme" };

/** Cycles the colour theme: the system's, light, dark. */
export function ThemeToggle() {
  const [choice, setChoice] = useState<ThemeChoice>(savedTheme);
  const next = nextTheme(choice);
  return (
    <button
      type="button"
      class="dw-theme secondary"
      data-theme-choice={choice}
      title={`${THEME_LABEL[choice]}: switch to ${THEME_LABEL[next].toLowerCase()}`}
      onClick={() => {
        saveTheme(next);
        setChoice(next);
      }}
    >
      {THEME_WORD[choice]}
      <span class="dw-wide"> theme</span>
    </button>
  );
}
