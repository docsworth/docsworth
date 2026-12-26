import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Prose } from "../src/components/pages.js";
import type { LoadAttachment } from "../src/attachments.js";

// An image or a diagram of the page opened full size: what's drawn already, by mouse and by keyboard, and
// nothing else a page can hold. That the focus stays in the dialog and goes back is the browser's own.

let box: HTMLElement;
beforeEach(() => {
  box = document.createElement("div");
  document.body.append(box);
});
afterEach(() => {
  render(null, box);
  box.remove();
  vi.restoreAllMocks();
});
const PNG = "iVBORw0KGgo=";
const load = vi.fn<LoadAttachment>(async () => ({ mime: "image/png", data: PNG, path: "knowledge/a.png" }) as Awaited<ReturnType<LoadAttachment>>);
const draw = (markdown: string, over: Partial<Parameters<typeof Prose>[0]> = {}) => render(<Prose markdown={markdown} pagePath="knowledge/a.md" pageIds={new Map([["knowledge/b.md", "b"]])} navigate={() => {}} knowledgeRoot="knowledge" loadAttachment={load} codeTools {...over} />, box);
const img = () => box.querySelector<HTMLImageElement>(".dw-prose img")!;
const dialog = () => box.querySelector<HTMLDialogElement>("dialog");
/** The image once its bytes are in it, as the browser says it's drawn. */
async function drawn() {
  await vi.waitFor(() => expect(img().src).toMatch(/^data:image\/png/));
  img().dispatchEvent(new Event("load"));
  return img();
}
const key = (el: Element, k: string, over: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...over });
  el.dispatchEvent(e);
  return e.defaultPrevented;
};
const click = (el: Element) => el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

/** Nothing opened, once what a click asks for would be drawn. */
async function unopened() {
  await new Promise((r) => setTimeout(r, 30));
  expect(dialog()).toBeNull();
}

describe("an image of the page", () => {
  it("opens by a click, as the very bytes on the page, and asks for nothing", async () => {
    draw("![The map](a.png)\n");
    const image = await drawn();
    expect([image.getAttribute("role"), image.tabIndex, image.getAttribute("aria-label"), image.getAttribute("aria-haspopup")]).toEqual(["button", 0, "View full size: The map", "dialog"]);
    const asked = load.mock.calls.length;
    click(image);
    await vi.waitFor(() => expect(dialog()?.open).toBe(true));
    expect(dialog()!.querySelector("img")!.src).toBe(image.src);
    expect(dialog()!.querySelector(".dw-full-foot span")!.textContent).toBe("The map");
    expect(load.mock.calls.length).toBe(asked);
    dialog()!.querySelector<HTMLButtonElement>(".dw-dialog-close")!.click();
    await vi.waitFor(() => expect(dialog()).toBeNull());
  });

  it("opens with Enter and with Space, which doesn't scroll the page, and not with either held with Cmd", async () => {
    draw("![x](a.png)\n");
    const image = await drawn();
    expect(key(image, "Enter", { metaKey: true })).toBe(false);
    expect(key(image, "a")).toBe(false);
    await unopened();
    for (const k of ["Enter", " "]) {
      expect(key(image, k)).toBe(true);
      await vi.waitFor(() => expect(dialog()?.open).toBe(true));
      dialog()!.close();
      await vi.waitFor(() => expect(dialog()).toBeNull());
    }
  });

  it("closes on a press beside it, never on one in it", async () => {
    draw("![x](a.png)\n");
    click(await drawn());
    await vi.waitFor(() => expect(dialog()?.open).toBe(true));
    click(dialog()!.querySelector("img")!);
    await new Promise((r) => setTimeout(r, 30));
    expect(dialog()?.open).toBe(true);
    click(dialog()!);
    await vi.waitFor(() => expect(dialog()).toBeNull());
  });

  it("fits the window, and its own size is one press away", async () => {
    draw("![x](a.png)\n");
    const image = await drawn();
    Object.defineProperties(image, { naturalWidth: { value: 4000 }, naturalHeight: { value: 1000 } });
    click(image);
    await vi.waitFor(() => expect(dialog()?.open).toBe(true));
    const size = () => ["width", "height"].map((a) => Number(dialog()!.querySelector("img")!.getAttribute(a)));
    expect(size()).toEqual([innerWidth - 64, Math.round((innerWidth - 64) / 4)]);
    const toggle = dialog()!.querySelector<HTMLButtonElement>(".dw-full-foot button")!;
    expect(toggle.textContent).toBe("Actual size");
    toggle.click();
    await vi.waitFor(() => expect(size()).toEqual([4000, 1000]));
    expect(toggle.textContent).toBe("Fit to the window");
  });

  it("isn't opened where its file is missing", async () => {
    draw("![gone](a.png)\n", { loadAttachment: async () => null });
    await vi.waitFor(() => expect(img().className).toContain("dw-attachment-missing"));
    img().dispatchEvent(new Event("load"));
    click(img());
    expect(img().getAttribute("role")).toBeNull();
    await unopened();
  });

  it("isn't opened while the browser hasn't drawn it", async () => {
    draw("text\n");
    // Its bytes there, and no `load`: one still being read, or that can't be.
    box.querySelector(".dw-prose")!.insertAdjacentHTML("beforeend", `<img class="dw-attachment" src="data:image/png;base64,${PNG}">`);
    click(img());
    expect(img().getAttribute("role")).toBeNull();
    await unopened();
    img().dispatchEvent(new Event("load"));
    click(img());
    expect(img().getAttribute("role")).toBe("button");
  });

  it("is none in a link, which is drawn as text: its click is the link's", () => {
    const navigate = vi.fn();
    for (const to of ["b.md", "https://a.example/", "a.png"]) {
      draw(`[![The map](a.png)](${to})\n`, { navigate });
      expect([box.querySelector(".dw-prose img"), box.querySelector(".dw-prose a")!.textContent]).toEqual([null, "image: The map"]);
    }
    draw("[![The map](a.png)](b.md)\n", { navigate });
    click(box.querySelector(".dw-prose a")!);
    expect(navigate).toHaveBeenCalledWith("/p/b");
  });

  it("is never one with an address of its own", async () => {
    draw("text\n");
    // As the page never draws one: only the app's `data:` images open, whatever else gets there.
    box.querySelector(".dw-prose")!.insertAdjacentHTML("beforeend", '<img class="dw-attachment" src="https://a.example/x.png">');
    img().dispatchEvent(new Event("load"));
    click(img());
    expect(img().getAttribute("role")).toBeNull();
    await unopened();
  });

  it("is an image alone outside the page view, and again while its file is asked for anew", async () => {
    draw("![x](a.png)\n", { codeTools: false });
    click(await drawn());
    expect(img().getAttribute("role")).toBeNull();
    await unopened();
    render(null, box);

    draw("![x](a.png)\n");
    expect((await drawn()).getAttribute("role")).toBe("button");
    draw("![x](a.png)\n", { loadAttachment: () => new Promise(() => {}) });
    expect(["role", "tabindex", "aria-label", "aria-haspopup"].filter((a) => img().hasAttribute(a))).toEqual([]);
  });
});

describe("a diagram", () => {
  it("opens as the picture it's drawn as, by the size it was given", async () => {
    draw("text\n");
    const src = "data:image/svg+xml;base64,PHN2Zy8+";
    box.querySelector(".dw-prose")!.insertAdjacentHTML("beforeend", `<div class="dw-diagram"><img src="${src}" alt="A diagram" width="300" height="200"></div>`);
    img().dispatchEvent(new Event("load"));
    expect(img().getAttribute("aria-label")).toBe("View full size: diagram");
    click(img());
    await vi.waitFor(() => expect(dialog()?.open).toBe(true));
    const full = dialog()!.querySelector("img")!;
    expect([full.src, full.className, full.getAttribute("width"), full.getAttribute("height")]).toEqual([src, "dw-full-diagram", "300", "200"]);
    expect(dialog()!.querySelector(".dw-full-foot button")).toBeNull();
  });
});
