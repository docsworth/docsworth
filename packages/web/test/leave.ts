import { render } from "preact";
import { act } from "preact/test-utils";

/**
 * Takes the app off each of `containers`, and has its screens do now what they do as they go: a draft's
 * last save, a listener's removal. Preact puts those off until after the next paint, by timers a busy
 * machine runs late, so a test that waits a fixed time for them can find a draft in the next one.
 */
export function leave(...containers: (HTMLElement | undefined)[]): void {
  void act(() => {
    for (const c of containers) {
      if (!c) continue;
      render(null, c);
      c.remove();
    }
  });
}
