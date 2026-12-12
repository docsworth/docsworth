import { h, render as mount } from "preact";
import { describe, expect, it, vi } from "vitest";
import { Prose } from "../src/components/pages.js";
import { renderMarkdown } from "../src/markdown.js";

// The renderer's attachments (R11): where the host draws them, an image naming one of the page's
// own is an <img> with no src and only fixed attributes, and a link to one a link to `#`; each
// carries the index of its destination, which stays in the host's list. Page text never reaches
// a src, an href or an attribute's name. Without the option, nothing changes (markdown.test.ts).

const PAGE = "knowledge/runbooks/deploy-production.md";
function render(md: string) {
  const attachments: string[] = [];
  const html = renderMarkdown(md, { pagePath: PAGE, pageIds: new Map(), attachments: { knowledgeRoot: "knowledge", found: attachments } });
  const root = document.createElement("div");
  root.innerHTML = html;
  return { root, attachments, html };
}

/** Every element's attributes, for the ones the renderer may write. */
function assertAttachmentsInert(root: HTMLElement) {
  expect(root.querySelectorAll("script, iframe, object, embed, style, link, svg, video, audio, source, form, base, meta").length).toBe(0);
  for (const el of root.querySelectorAll("*")) for (const a of el.getAttributeNames()) expect(a, el.outerHTML).not.toMatch(/^on|^style$|^src$|^srcset$/i);
  for (const img of root.querySelectorAll("img")) {
    expect(img.getAttributeNames().filter((n) => n !== "title").sort(), img.outerHTML).toEqual(["alt", "class", "data-dw-att"]);
    expect(img.getAttribute("class")).toBe("dw-attachment");
    expect(img.getAttribute("data-dw-att")).toMatch(/^\d+$/);
  }
  for (const a of root.querySelectorAll("a[data-dw-att]")) {
    expect(a.getAttributeNames().sort(), a.outerHTML).toEqual(["class", "data-dw-att", "href"]);
    expect([a.getAttribute("href"), a.getAttribute("class")]).toEqual(["#", "dw-attachment-link"]);
  }
}

describe("attachments, where the host draws them (R11)", () => {
  it("marks an image of the page's own, keeping its destination in the list only", () => {
    const { root, attachments } = render('![The pipeline](deploy-production.assets/pipeline.png "How it ships")');
    const img = root.querySelector("img")!;
    expect(img.getAttribute("alt")).toBe("The pipeline");
    expect(img.getAttribute("title")).toBe("How it ships");
    expect(attachments[Number(img.getAttribute("data-dw-att"))]).toBe("deploy-production.assets/pipeline.png");
    expect(img.hasAttribute("src")).toBe(false);
    assertAttachmentsInert(root);
  });

  it("marks a link to a PDF, and to an image, as downloads; each element's index names its own destination", () => {
    const { root, attachments } = render("![a](a.png) see [the form](forms/form.pdf) and [the shot](b.jpg) ![c](../img/c.webp)");
    expect([...attachments].sort()).toEqual(["../img/c.webp", "a.png", "b.jpg", "forms/form.pdf"]);
    expect([...root.querySelectorAll("[data-dw-att]")].map((e) => [e.tagName, attachments[Number(e.getAttribute("data-dw-att"))], e.textContent])).toEqual([
      ["IMG", "a.png", ""],
      ["A", "forms/form.pdf", "the form"],
      ["A", "b.jpg", "the shot"],
      ["IMG", "../img/c.webp", ""],
    ]);
    assertAttachmentsInert(root);
  });

  it.each([
    ["an alt that is markup", '![" onerror="alert(1)" x="](a.png)'],
    ["an alt with a tag", "![<img src=x onerror=alert(1)>](a.png)"],
    ["a destination that is markup", '![a](<a" onerror="alert(1).png>)'],
    ["a title that is markup", '![a](a.png "\\" onload=\\"alert(1)")'],
    ["a link destination that is markup", '[x](<f" onclick="alert(1).pdf>)'],
    ["a link text that is markup", "[<b onclick=alert(1)>x</b>](f.pdf)"],
  ])("writes only fixed attributes for %s", (_, md) => {
    const { root } = render(md);
    expect(root.querySelectorAll("[data-dw-att]").length).toBe(1);
    assertAttachmentsInert(root);
  });

  it.each([
    ["an external image", "![p](https://evil.example/p.png)", "image: p"],
    ["a protocol-relative image", "![p](//evil.example/p.png)", "image: p"],
    ["a data image", "![p](data:image/png;base64,AAAA)", "image: p"],
    ["an SVG", "![d](d.svg)", "image: d"],
    ["a script scheme dressed as a png", "![p](javascript:alert(1).png)", "image: p"],
    ["an image inside a link", "[![badge](b.png)](https://ci.example)", "image: badge"],
    ["a fragment only", "![p](#x.png)", "image: p"],
  ])("leaves %s as before: no element fetches it", (_, md, label) => {
    const { root, attachments } = render(md);
    expect(attachments).toEqual([]);
    expect(root.querySelector("img")).toBeNull();
    expect(root.textContent).toContain(label);
  });

  it("leaves an image outside the knowledge root as a link (the self-review's nit)", () => {
    const { root, attachments } = render("![logo](../../static/img/logo.png)");
    expect(attachments).toEqual([]);
    expect(root.querySelector("img")).toBeNull();
    expect(root.textContent).toContain("image: logo");
  });

  it("leaves a link to a page, or to a file of another type, as before", () => {
    const { root, attachments } = render("[log](run.log) [zip](a.zip) [x](../../outside.pdf.txt)");
    expect(attachments).toEqual([]);
    expect(root.querySelectorAll("a").length).toBe(0);
  });
});

describe("Prose draws them, and draws again when only a destination changes (Codex's final branch review)", () => {
  // A one-pixel PNG as base64, told apart by the name it was asked for (only its prefix is read back).
  const PNG = "iVBORw0KGgo=";
  const OTHER = "iVBORw0KGgoA";
  const load = vi.fn(async (src: string) => ({ path: src, mime: "image/png", data: src.includes("b.png") ? OTHER : PNG }));
  const prose = (markdown: string) => h(Prose, { markdown, pagePath: PAGE, pageIds: new Map(), navigate: () => {}, knowledgeRoot: "knowledge", loadAttachment: load });

  it("asks for the new file and shows it, though the HTML is the same", async () => {
    const box = document.createElement("div");
    document.body.appendChild(box);
    mount(prose("![same](deploy-production.assets/a.png)\n"), box);
    await vi.waitFor(() => expect(box.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${PNG}`));
    mount(prose("![same](deploy-production.assets/b.png)\n"), box);
    await vi.waitFor(() => expect(box.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${OTHER}`));
    expect(load.mock.calls.map(([src]) => src)).toEqual(["deploy-production.assets/a.png", "deploy-production.assets/b.png"]);
    mount(null, box);
    box.remove();
  });

  it("shows no old image while one that can't be drawn is asked for", async () => {
    const box = document.createElement("div");
    document.body.appendChild(box);
    const missing = vi.fn(async (src: string) => (src.includes("a.png") ? { path: src, mime: "image/png", data: PNG } : null));
    mount(h(Prose, { markdown: "![x](deploy-production.assets/a.png)\n", pagePath: PAGE, pageIds: new Map(), navigate: () => {}, knowledgeRoot: "knowledge", loadAttachment: missing }), box);
    await vi.waitFor(() => expect(box.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${PNG}`));
    mount(h(Prose, { markdown: "![x](deploy-production.assets/gone.png)\n", pagePath: PAGE, pageIds: new Map(), navigate: () => {}, knowledgeRoot: "knowledge", loadAttachment: missing }), box);
    await vi.waitFor(() => expect(box.querySelector("img")?.classList.contains("dw-attachment-missing")).toBe(true));
    expect(box.querySelector("img")?.hasAttribute("src")).toBe(false);
    mount(null, box);
    box.remove();
  });

  it("keeps the newer answer when an older one comes after it", async () => {
    const box = document.createElement("div");
    document.body.appendChild(box);
    let answerA!: (v: { path: string; mime: string; data: string }) => void;
    const slow = vi.fn((src: string) => (src.includes("a.png") ? new Promise<{ path: string; mime: string; data: string }>((r) => (answerA = r)) : Promise.resolve({ path: src, mime: "image/png", data: OTHER })));
    const at = (file: string) => h(Prose, { markdown: `![x](deploy-production.assets/${file})\n`, pagePath: PAGE, pageIds: new Map(), navigate: () => {}, knowledgeRoot: "knowledge", loadAttachment: slow });
    mount(at("a.png"), box);
    mount(at("b.png"), box);
    await vi.waitFor(() => expect(box.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${OTHER}`));
    answerA({ path: "a", mime: "image/png", data: PNG });
    await new Promise((r) => setTimeout(r, 10));
    expect(box.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${OTHER}`);
    mount(null, box);
    box.remove();
  });

  it("keeps the newer page's image when the older page's answer for the same destination comes later (the merge gate's finding)", async () => {
    const box = document.createElement("div");
    document.body.appendChild(box);
    let answerA!: (v: { path: string; mime: string; data: string }) => void;
    const fromA = vi.fn(() => new Promise<{ path: string; mime: string; data: string }>((r) => (answerA = r)));
    const fromB = vi.fn(async () => ({ path: "knowledge/b/logo.png", mime: "image/png", data: OTHER }));
    // Two pages, one text: the same HTML, so the same <img>, asking for the same destination.
    const on = (pagePath: string, load: typeof fromA) => h(Prose, { markdown: "![x](logo.png)\n", pagePath, pageIds: new Map(), navigate: () => {}, knowledgeRoot: "knowledge", loadAttachment: load });
    mount(on("knowledge/a/index.md", fromA), box);
    mount(on("knowledge/b/index.md", fromB), box);
    await vi.waitFor(() => expect(box.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${OTHER}`));
    answerA({ path: "knowledge/a/logo.png", mime: "image/png", data: PNG });
    await new Promise((r) => setTimeout(r, 10));
    expect(box.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${OTHER}`);
    mount(null, box);
    box.remove();
  });

  it("draws again from a new source, though the text is the same, and drops the old source's late answer (the merge gate's finding)", async () => {
    const box = document.createElement("div");
    document.body.appendChild(box);
    let answerOld!: (v: { path: string; mime: string; data: string }) => void;
    const oldSource = vi.fn(() => new Promise<{ path: string; mime: string; data: string }>((r) => (answerOld = r)));
    const newSource = vi.fn(async () => ({ path: "x", mime: "image/png", data: OTHER }));
    // One page, one text, the same links and handlers: only the source of its files changes (another version of it).
    const ids = new Map<string, string>();
    const navigate = () => {};
    const from = (load: typeof oldSource) => h(Prose, { markdown: "![x](deploy-production.assets/a.png)\n", pagePath: PAGE, pageIds: ids, navigate, knowledgeRoot: "knowledge", loadAttachment: load });
    mount(from(oldSource), box);
    mount(from(newSource), box);
    await vi.waitFor(() => expect(box.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${OTHER}`));
    answerOld({ path: "x", mime: "image/png", data: PNG });
    await new Promise((r) => setTimeout(r, 10));
    expect(box.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${OTHER}`);
    mount(null, box);
    box.remove();
  });
});
