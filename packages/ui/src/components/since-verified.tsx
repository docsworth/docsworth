import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { ofNamed } from "../../../../src/core/since-words.js";
import type { DocsworthClient } from "../client.js";
import type { ChangedSinceVerified, FileSince } from "../types.js";
import { useCall } from "./call.js";

// Beside Verify: which of the files the page names changed since it was verified, so whoever is asked whether it's
// still true knows where to look first. It never says that the page is right: with none of them changed, the rest of
// what it says still wants reading. Asked for apart from the page, which never waits for it.

/** How many are listed before the rest are asked for. */
const LISTED = 5;

/** What happened to a file, or in a folder: a link to it where the pages are on GitHub. */
function What({ file: { change, to, edited, files, commits, day, commit, url } }: { file: FileSince }) {
  const often = commits === 1 ? `1 commit, on ${day}` : `${commits} commits, the last on ${day}`;
  const said: ComponentChildren =
    change === "moved" ? <>moved to <code>{to}</code> on {day}</> : change !== "changed" ? `${change} on ${day}` : files ? `${files} files in ${often}` : often;
  const later = edited && ", and its text changed";
  return url ? (
    <a href={url} target="_blank" rel="noopener noreferrer">
      {said}
      {later}
    </a>
  ) : (
    <>
      {said} ({commit.slice(0, 7)}){later}
    </>
  );
}

const REST = "Check the rest of what it says.";
/** What's said of them all, before those that are listed; nothing where the page names none. */
function lead({ since, files, together, why, ...of }: Extract<ChangedSinceVerified, { since: string }>): string {
  const day = `since it was verified on ${since}`;
  const some = (n: number) => ofNamed(n, of).replace(/^./, (first) => first.toUpperCase());
  if (files.length) return `${some(files.length)} changed ${day}:`;
  if (why) return `Couldn't tell whether the files it names changed ${day}: ${why}.`;
  if (!of.named) return "";
  if (together) return `${some(together)} changed ${day}, only along with the page itself. ${REST}`;
  return `${some(0)} ${of.named === 1 ? "hasn't changed" : "changed"} ${day}. ${REST}`;
}

/** `onTold` is given the paths it lists that aren't there now, so that the rail's list of those leaves them out: no file is told of twice. */
export function SinceVerified({ client, id, onTold }: { client: DocsworthClient; id: string; onTold: (paths: ReadonlySet<string>) => void }) {
  const call = useCall(() => client.call<ChangedSinceVerified>("ui_since_verified", { id }), `since:${id}`);
  const [all, setAll] = useState(false);
  const said = call.data;
  const files = said && said.since !== null ? said.files : [];
  const shown = all ? files : files.slice(0, LISTED);
  useEffect(() => {
    onTold(new Set(shown.filter((f) => f.change === "moved" || f.change === "removed").map((f) => f.path)));
    return () => onTold(new Set());
  }, [said, all]);
  if (call.error) return <div class="dw-since">Couldn't check whether the files it names changed.</div>;
  if (!said || said.since === null) return null;
  const row = (f: FileSince) => (
    <>
      <code>{f.path}</code>: <What file={f} />
    </>
  );
  return (
    <div class="dw-since" role="status">
      {lead(said)} {files.length === 1 && row(files[0]!)}
      {files.length > 1 && (
        <ul>
          {shown.map((f) => (
            <li key={f.path}>{row(f)}</li>
          ))}
        </ul>
      )}
      {shown.length < files.length && (
        <button type="button" class="dw-linklike" onClick={() => setAll(true)}>
          Show {files.length - shown.length} more
        </button>
      )}
      {files.length > 0 && said.together > 0 && <div class="dw-muted">{said.together} more changed only along with the page itself.</div>}
      {files.length > 0 && said.why && <div class="dw-muted">Others may have changed too: {said.why}.</div>}
      {said.busy.length > 0 && (
        <div class="dw-muted">
          Not counted, since {said.busy.length === 1 ? "it changes" : "they change"} all the time:{" "}
          {said.busy.map((path, i) => (
            <>
              {i > 0 && ", "}
              <code>{path}</code>
            </>
          ))}
          .
        </div>
      )}
      {said.elsewhere !== undefined && <div class="dw-muted">{said.elsewhere === 1 ? "Its file in another repository is" : "Its files in other repositories are"} under Files it describes.</div>}
    </div>
  );
}
