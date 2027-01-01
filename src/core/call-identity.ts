import { AsyncLocalStorage } from "node:async_hooks";
import type { Identity } from "./acl.js";
import type { GitHubClient } from "./github.js";
import type { IdentitySource } from "./service.js";

// One identity for a whole tool call. A call asks who its caller is more than once (`read` does, and
// the audit log after it), and GitHub can go, come back or say no in between: its pages, its mark and
// its audit event would then speak of different callers. So a call goes by who it began with; a write,
// which asks GitHub itself, goes by that answer from then on.

export interface ToolCall {
  who?: Identity;
  /** The server took it up. The audit log begins a call to read its caller afterwards; one already taken up is another call's. */
  begun?: true;
}

const calls = new AsyncLocalStorage<ToolCall>();

/** Runs `run`, and all it goes on to, as part of `call`. */
export const inCall = <T>(call: ToolCall, run: () => T): T => calls.run(call, run);
export const thisCall = (): ToolCall | undefined => calls.getStore();

/** The server's side of a call: the one the audit log just began, or its own. Never one already under way, whose caller could be long out of date. */
export function takeCall<T>(run: () => T): T {
  const outer = thisCall();
  const call: ToolCall = outer && !outer.begun ? outer : {};
  call.begun = true;
  return inCall(call, run);
}

/** A client for a caller GitHub can't confirm: whatever it's asked, it says at once that GitHub can't be reached, sending nothing. */
const outOfReach = (gh: GitHubClient): GitHubClient =>
  gh.within(0).wrapped(() => async () => {
    throw new TypeError("GitHub can't be reached");
  });

/** `inner`, answering each call with one identity. Outside a tool call it's `inner`. */
export function perCall(inner: IdentitySource): IdentitySource {
  return {
    get github() {
      const gh = inner.github;
      return gh && thisCall()?.who?.unconfirmed ? outOfReach(gh) : gh;
    },
    async get() {
      const call = thisCall();
      if (!call) return inner.get();
      if (call.who) return call.who;
      const who = await inner.get();
      return (call.who ??= who); // two asked at once: the first to know
    },
    async fresh() {
      const who = await inner.fresh();
      const call = thisCall();
      if (call) call.who = who;
      return who;
    },
    known: () => inner.known?.() ?? null,
    close: () => inner.close?.(),
    localFile: () => inner.localFile?.() ?? null,
  };
}
