import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CheckLinks, LinkCheck } from "../src/components/link-check.js";
import { linksTo } from "../src/link-check.js";

// The line by the editor that says which links of the text lead nowhere. That the server answers a hidden page
// as one that isn't there: test/dead-links.property.test.ts.

const FROM = "knowledge/guides/here.md";
const to = (md: string, from = FROM) => linksTo(md, from, "knowledge");
const paths = (md: string, from?: string) => to(md, from).pages.map((l) => l.path);

describe("linksTo", () => {
  it("gives each link to a place under the knowledge root where only a page could be, by its words", () => {
    expect(to("[the **old** `guide`](./old.md#steps) and [again](./old.md#steps), ![a picture](../b.md), [ref]\n\n[ref]: <../on call.md>\n")).toEqual({
      pages: [
        { text: "the old guide", dest: "./old.md#steps", path: "knowledge/guides/old.md" },
        { text: "a picture", dest: "../b.md", path: "knowledge/b.md" },
        { text: "ref", dest: "../on%20call.md", path: "knowledge/on call.md" },
      ],
      headings: [],
      restricted: 0,
    });
    // With no extension, or a folder's: no page is there, and a mistyped link most often looks so.
    expect(paths("[a](old) [b](../runbooks/) [c](/knowledge/x.md) [d](../X.MD?plain=1) [e](a%2Fb.md) [f](100%.md)")).toEqual(["knowledge/guides/old", "knowledge/runbooks", "knowledge/x.md", "knowledge/X.MD", "knowledge/guides/a%2Fb.md", "knowledge/guides/100%.md"]);
  });

  it("leaves out what isn't one: other sites, attachments, files outside the root, a docs site's routes, and code", () => {
    expect(to("[a](https://x.example/old.md) [b](//x.example/old.md) [c](mailto:a@b.example) [d](here.assets/a.png) [e](../../README.md) [f](../../../../up.md) [g](/guides/old) [h](?x=1) [i]() `[j](old.md)`\n\n    [k](old.md)\n\n```\n[l](old.md)\n```\n")).toEqual({ pages: [], headings: [], restricted: 0 });
  });

  it("gives each link to a heading this text hasn't got, by the page view's ids", () => {
    const text = "# Title\n\n## Set up\n\n### Set up\n\n## Named {#mine}\n\n<a id=\"old\"></a>\n\n";
    expect(to(`${text}[a](#set-up) [b](#set-up-1) [c](#mine) [d](#old) [e](#) [f](#Top) [g](#comment-0123456789abcdef)`).headings).toEqual([]);
    // One in an example of code is none, nor in a comment, nor in another attribute's words.
    expect(to("[a](#x) [b](#y)\n\n<input name=\"x\"> <a name=\"y\"></a>\n").headings.map((l) => l.dest)).toEqual(["#x"]);
    expect(to("[a](#x)\n\n<span title=\"id=x\">words</span> id=x\n").headings.map((l) => l.dest)).toEqual(["#x"]);
    expect(to("[a](#x) [b](#y) [c](#z) [d](#w)\n\nWrite `<a id=\"x\">`.\n\n```html\n<a id=\"y\"></a>\n```\n\nNow <a name=z></a>.\n\n<!-- <a id=\"w\"></a> -->\n").headings.map((l) => l.dest)).toEqual(["#x", "#y", "#w"]);
    expect(to(`${text}[a](#setup) [the title](#title) [c](#Set-up) [d](#%) [e](here.md#none)`).headings).toEqual([
      { text: "a", dest: "#setup" },
      { text: "the title", dest: "#title" },
      { text: "c", dest: "#Set-up" },
      { text: "d", dest: "#%25" },
    ]);
  });

  it("counts the places the text reads [restricted page]", () => {
    expect(to("See [restricted page], then [restricted page].\n")).toMatchObject({ pages: [], restricted: 2 });
  });
});

describe("the line", () => {
  const root = document.createElement("div");
  document.body.append(root);
  afterEach(() => render(null, root));
  const show = (text: string, check: CheckLinks, from = FROM) => render(<LinkCheck text={text} from={from} root="knowledge" check={check} pause={0} />, root);
  const said = () => [...root.querySelectorAll("p")].map((p) => p.textContent);

  it("names the links that lead to no page this person can see, and says what the text shows by itself", async () => {
    const check = vi.fn<CheckLinks>(async (asked) => ({ none: asked.filter((p) => p.includes("old")), others: 1 }));
    show("[old guide](old.md), [fine](fine.md), [restricted page], [ours](../ours.md) and [steps](#steps)", check);
    await vi.waitFor(() =>
      expect(said()).toEqual([
        "\u201cold guide\u201d (old.md) leads to no page you can see.",
        "One link here reads [restricted page]: it leads to no page you can see, for another team or not there at all. Such a line is changed in the file itself: docsworth lint names the links to nothing.",
        "One link leads to a page not everyone who reads this one can see. They'll see [restricted page] there.",
        "\u201csteps\u201d (#steps) leads to no heading on this page.",
      ]),
    );
    expect(check.mock.calls).toEqual([[["knowledge/guides/fine.md", "knowledge/guides/old.md", "knowledge/ours.md"]]]);
  });

  it("says a few by name and counts the rest, a long one cut", async () => {
    show(`${[1, 2, 3, 4, 5].map((n) => `[old ${n}](old-${n}.md)`).join(" ")}\n`, async (none) => ({ none, others: 0 }));
    await vi.waitFor(() => expect(said()).toEqual(["\u201cold 1\u201d (old-1.md), \u201cold 2\u201d (old-2.md), \u201cold 3\u201d (old-3.md) and 2 more lead to no page you can see."]));
    show(`[${"word ".repeat(30)}](old.md) [x](x.md)`, async (none) => ({ none, others: 0 }));
    await vi.waitFor(() => expect(said()[0]).toMatch(/^\u201c(?:word ){11}word\u2026\u201d \(old\.md\) and \u201cx\u201d \(x\.md\) lead to no page you can see\.$/));
  });

  it("asks once typing has paused, and only as where the links lead changes", async () => {
    const check = vi.fn<CheckLinks>(async (none) => ({ none, others: 0 }));
    show("[a](a.md)", check);
    await vi.waitFor(() => expect(said()).toHaveLength(1));
    show("[a](a.md) and more", check);
    show("[a](a.md) and [b](b.md)", check);
    await vi.waitFor(() => expect(said()).toEqual(["\u201ca\u201d (a.md) and \u201cb\u201d (b.md) lead to no page you can see."]));
    expect(check).toHaveBeenCalledTimes(2);
    show("Nothing now.", check);
    await vi.waitFor(() => expect(said()).toEqual([]));
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("asks again where the page's audience changes under it: who can't see a link's page has changed", async () => {
    const at = (acl: string) => render(<LinkCheck text="[a](a.md)" from={FROM} root="knowledge" acl={acl} check={async () => ({ none: [], others: acl === "internal" ? 1 : 0 })} pause={0} />, root);
    at("payments");
    await new Promise((r) => setTimeout(r, 20));
    expect(said()).toEqual([]);
    at("internal");
    await vi.waitFor(() => expect(said()).toEqual(["One link leads to a page not everyone who reads this one can see. They'll see [restricted page] there."]));
  });

  it("takes no answer about links the text has since lost", async () => {
    const answers: ((a: { none: string[]; others: number }) => void)[] = [];
    const check: CheckLinks = () => new Promise((done) => answers.push(done));
    show("[a](a.md)", check);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    show("[b](b.md)", check);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!({ none: ["knowledge/guides/b.md"], others: 0 });
    await vi.waitFor(() => expect(said()).toHaveLength(1));
    answers[0]!({ none: [], others: 3 });
    await new Promise((r) => setTimeout(r, 20));
    expect(said()).toEqual(["\u201cb\u201d (b.md) leads to no page you can see."]);
  });

  it("asks for a great many in calls the server takes, and says nothing of pages where it has no answer", async () => {
    const many = Array.from({ length: 450 }, (_, i) => `[p${i}](p${i}.md)`).join(" ");
    const check = vi.fn<CheckLinks>(async (none) => ({ none: none.slice(0, 1), others: 2 }));
    show(many, check);
    await vi.waitFor(() => expect(said()[1]).toContain("6 links lead to pages"));
    expect(check.mock.calls.map(([p]) => p.length)).toEqual([200, 200, 50]);
    show("[a](a.md) [restricted page]", async () => Promise.reject(new Error("Tool ui_link_check not found")));
    await vi.waitFor(() => expect(said()).toEqual(["One link here reads [restricted page]: it leads to no page you can see, for another team or not there at all. Such a line is changed in the file itself: docsworth lint names the links to nothing."]));
  });
});
