import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LinkPreview } from "../src/components/link-preview.js";
import type { LinkedPage } from "../src/types.js";

// What a link in the page goes to, shown by resting on it or focusing it. What it may show is the rail's
// answer, which test/finding-work.property.test.ts (core's) holds to the page's own audience.

const PAGE = { id: "b", title: "Rollback", path: "knowledge/b.md", type: "runbook", status: "canonical", owner_team: "platform", last_verified: "2026-10-01", due: null, sla_state: "fresh", citable: true, description: "How to <b>roll</b> back with `deploy <i>undo</i>`" } as unknown as LinkedPage;
let box: HTMLElement;
let root: HTMLElement;
beforeEach(() => {
  vi.useFakeTimers();
  root = document.createElement("div");
  root.innerHTML = '<p><a href="/p/b#steps">roll <em>it</em> back</a> <a href="/p/b">again</a> <a href="/p/hidden-from-it">other</a> <a href="/edit/b">edit</a></p>';
  box = document.createElement("div");
  document.body.append(root, box);
});
afterEach(() => {
  render(null, box);
  vi.useRealTimers();
  document.body.replaceChildren();
});
const show = async (pages: LinkedPage[] | null = [PAGE], drawn: { root: HTMLElement } | null = { root }) => {
  render(<LinkPreview drawn={drawn} pages={pages} />, box);
  await vi.advanceTimersByTimeAsync(50); // its effects
};
const link = (i = 0) => root.querySelectorAll("a")[i]!;
const card = () => box.querySelector<HTMLElement>(".dw-peek");
const wait = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await vi.advanceTimersByTimeAsync(20);
};
const point = (type: string, target: Element, relatedTarget: Element | null = null, pointerType = "mouse") => target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType, relatedTarget } as PointerEventInit));
/** Focus as a keyboard gives it, or a mouse. */
const focus = (el: HTMLElement, visible = true) => {
  const real = el.matches.bind(el);
  vi.spyOn(el, "matches").mockImplementation((s: string) => (s === ":focus-visible" ? visible : real(s)));
  el.focus();
};
const press = async (key: string) => {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  document.body.dispatchEvent(e);
  await vi.advanceTimersByTimeAsync(20);
  return e.defaultPrevented;
};

describe("a link's preview", () => {
  it("opens once the pointer has rested, with the page's facts as text, and is the link's description", async () => {
    await show();
    point("pointerover", link());
    await wait(300);
    expect(card()).toBeNull();
    await wait(100);
    expect(card()!.getAttribute("role")).toBe("tooltip");
    expect(card()!.querySelector("b")!.textContent).toBe("Rollback");
    for (const words of ["runbook", "platform", "2026-10-01"]) expect(card()!.textContent).toContain(words);
    // The page's words are text, and nothing on the card is a link: it's gone once the link is left.
    expect(card()!.querySelector("p")!.textContent).toBe("How to <b>roll</b> back with deploy <i>undo</i>");
    expect(card()!.querySelector("p code")!.textContent).toBe("deploy <i>undo</i>");
    expect(card()!.querySelector("a, button, p b, p i")).toBeNull();
    expect(link().getAttribute("aria-describedby")).toBe(card()!.id);
    point("pointerout", link());
    await wait(200);
    expect(card()).toBeNull();
    expect(link().hasAttribute("aria-describedby")).toBe(false);
  });

  it("shows nothing for a link crossed, touched, to a page it isn't given, or to no page", async () => {
    await show();
    point("pointerover", link());
    await wait(200);
    point("pointerout", link());
    await wait(1000);
    expect(card()).toBeNull();
    point("pointerover", link(), null, "touch");
    await wait(1000);
    expect(card()).toBeNull();
    for (const i of [2, 3]) {
      point("pointerover", link(i));
      await wait(1000);
      expect(card()).toBeNull();
      expect(link(i).getAttributeNames()).toEqual(["href"]);
      point("pointerout", link(i));
    }
    await show(null);
    point("pointerover", link());
    await wait(1000);
    expect(card()).toBeNull();
  });

  it("stays while the pointer goes to the card, and among what the link holds", async () => {
    await show();
    point("pointerover", link());
    await wait(400);
    point("pointerout", link(), link().querySelector("em"));
    await wait(1000);
    expect(card()).not.toBeNull();
    point("pointerout", link());
    await wait(100);
    card()!.dispatchEvent(new PointerEvent("pointerenter"));
    await wait(1000);
    expect(card()).not.toBeNull();
    card()!.dispatchEvent(new PointerEvent("pointerleave"));
    await wait(200);
    expect(card()).toBeNull();
  });

  it("opens on focus from the keyboard, not from a press, and a passing pointer doesn't close it", async () => {
    await show();
    focus(link(), false);
    await wait(1000);
    expect(card()).toBeNull();
    link().blur();
    focus(link());
    await wait(400);
    expect(card()).not.toBeNull();
    point("pointerover", link());
    point("pointerout", link());
    await wait(1000);
    expect(card()).not.toBeNull();
    link().blur();
    await wait(0);
    expect(card()).toBeNull();
  });

  it("closes with Escape, which goes no further, and stays closed till the link is left", async () => {
    await show();
    expect(await press("Escape")).toBe(false);
    point("pointerover", link());
    await wait(400);
    expect(await press("Escape")).toBe(true);
    expect(card()).toBeNull();
    point("pointerover", link().querySelector("em")!, link());
    await wait(1000);
    expect(card()).toBeNull();
    point("pointerout", link());
    point("pointerover", link());
    await wait(400);
    expect(card()).not.toBeNull();
  });

  it("closes on a press, and with the page it's on", async () => {
    await show();
    point("pointerover", link());
    await wait(400);
    point("pointerdown", link());
    await wait(0);
    expect(card()).toBeNull();
    point("pointerover", link(1), link());
    await wait(400);
    expect(card()).not.toBeNull();
    await show([PAGE], { root: document.createElement("div") });
    await wait(0);
    expect(card()).toBeNull();
  });

  it.each([100, 900])("opens for a link rested on before the page's list came, %i ms after", async (ms) => {
    const drawn = { root };
    await show(null, drawn);
    point("pointerover", link());
    await wait(ms);
    expect(card()).toBeNull();
    await show([PAGE], drawn);
    await wait(400);
    expect(card()!.querySelector("b")!.textContent).toBe(PAGE.title);
    point("pointerout", link());
    await wait(200);
    expect(card()).toBeNull();
  });

  it("doesn't open for a link left before the page's list came", async () => {
    const drawn = { root };
    await show(null, drawn);
    point("pointerover", link());
    await wait(900);
    point("pointerout", link());
    await wait(200);
    await show([PAGE], drawn);
    await wait(400);
    expect(card()).toBeNull();
  });

  it("stays the focused link's when a pointer has rested on it too, and gone", async () => {
    await show();
    focus(link());
    await wait(400);
    point("pointerover", link());
    await wait(900);
    point("pointerout", link());
    await wait(900);
    expect(card()).not.toBeNull();
  });

  it("closes as soon when the pointer goes on to a link it isn't given", async () => {
    await show();
    point("pointerover", link());
    await wait(400);
    expect(card()).not.toBeNull();
    point("pointerout", link(), link(2));
    point("pointerover", link(2), link());
    await wait(200);
    expect(card()).toBeNull();
  });

  it("is measured whole again for another link to the page", async () => {
    // A card's height is what it holds, up to the most it's let.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return Math.min(360, parseFloat(this.style.maxHeight) || Infinity);
    });
    const at = (el: Element, top: number, bottom: number) => vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ top, bottom, left: 40, right: 90, width: 50, height: bottom - top } as DOMRect);
    await show();
    at(link(), 330, 410); // on four lines: 346 px under it, 318 over, so cut
    at(link(1), 380, 400); // on one: 356 under, where the cut card would fit, and 368 over, where all of it does
    point("pointerover", link());
    await wait(400);
    expect([card()!.style.maxHeight, card()!.style.top]).toEqual(["346px", "416px"]);
    point("pointerout", link(), link(1));
    point("pointerover", link(1), link());
    await wait(400);
    expect([card()!.style.maxHeight, card()!.style.top]).toEqual(["368px", "14px"]);
    vi.restoreAllMocks();
  });

  it.each<[string, { top: number; bottom: number; left: number }, number, Record<string, string>]>([
    ["under the link", { top: 100, bottom: 120, left: 40 }, 200, { top: "126px", left: "40px" }],
    ["over it where there's no room under", { top: 700, bottom: 720, left: 40 }, 200, { top: "494px", left: "40px" }],
    ["under it, cut, where neither has the room", { top: 300, bottom: 320, left: 40 }, 900, { top: "326px", maxHeight: "436px" }],
    ["within the window", { top: 100, bottom: 120, left: 990 }, 200, { left: "718px" }],
  ])("is %s", async (_name, at, height, want) => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(height);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(300);
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1024);
    expect([innerWidth, innerHeight]).toEqual([1024, 768]);
    await show();
    vi.spyOn(link(), "getBoundingClientRect").mockReturnValue({ ...at, right: at.left + 50, width: 50, height: at.bottom - at.top } as DOMRect);
    point("pointerover", link());
    await wait(400);
    expect(Object.fromEntries(Object.keys(want).map((k) => [k, card()!.style[k as "top"]]))).toEqual(want);
    vi.restoreAllMocks();
  });
});
