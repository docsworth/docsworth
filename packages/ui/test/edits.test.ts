import { describe, expect, it } from "vitest";
import { applyInOrder, EditRefused, editsFor, NOTHING_CHANGED, PLACEHOLDER_CHANGED, PLACEHOLDER_CONTEXT, proposeChange, UNANCHORED } from "../src/edits.js";

// What the web editor sends as propose_edit `edits`. Each case states the exact edits: a test
// that only applied them would pass with the whole body as one edit, which keeps nothing that
// changed upstream elsewhere on the page. The property test against core's own applyEdits is
// packages/web/test/edits-property.test.ts (it needs Node's types).

/** The edits, and that applying them the server's way to a file turns it into `want`. */
function check(loaded: string, edited: string, want: { old: string; new: string }[], file = { fm: "---\nid: p\n---\n", result: "" }) {
  const r = editsFor(loaded, edited);
  expect(r).toEqual({ kind: "edits", edits: want });
  if (file.result) expect(applyInOrder(file.fm + loaded, want)).toBe(file.fm + file.result);
}

describe("editsFor: only what changed, anchored to whole lines", () => {
  it("one changed line", () => {
    check("# T\n\nalpha\nbeta\ngamma\n", "# T\n\nalpha\nBETA\ngamma\n", [{ old: "\nbeta\n", new: "\nBETA\n" }], { fm: "---\nid: p\n---\n", result: "# T\n\nalpha\nBETA\ngamma\n" });
  });

  it("an insert at the start takes the next line as context, anchored by the frontmatter's line break", () => {
    check("a\nb\n", "z\na\nb\n", [{ old: "\na\n", new: "\nz\na\n" }], { fm: "---\nid: p\n---\n", result: "z\na\nb\n" });
  });

  it("an insert at the end takes the line before as context", () => {
    check("a\nb\n", "a\nb\nc\n", [{ old: "\nb\n", new: "\nb\nc\n" }]);
  });

  it("a deleted line", () => {
    check("a\nb\nc\n", "a\nc\n", [{ old: "\nb\n", new: "\n" }], { fm: "---\nid: p\n---\n", result: "a\nc\n" });
  });

  it("a repeated line widens until it occurs once", () => {
    check("step\nrun\nstep\nrun\n", "step\nrun\nstep\nRUN\n", [{ old: "\nrun\nstep\nrun\n", new: "\nrun\nstep\nRUN\n" }]);
  });

  it("a body `---` widens past the frontmatter's closing fence", () => {
    check("Intro\n---\nmore\n", "Intro\nmore\n", [{ old: "\nIntro\n---\n", new: "\nIntro\n" }], { fm: "---\nid: p\n---\n", result: "Intro\nmore\n" });
  });

  it("a body line that ends a frontmatter line doesn't match it", () => {
    check("Payments API\nmore\n", "Payments service\nmore\n", [{ old: "\nPayments API\n", new: "\nPayments service\n" }], {
      fm: "---\nid: p\ndescription: Payments API\n---\n",
      result: "Payments service\nmore\n",
    });
  });

  it("a line that could also be a frontmatter line widens to one that can't", () => {
    // Under drift, an `old` of frontmatter-like lines alone could find its only match in the
    // frontmatter and change it there.
    check("Intro text.\nreview_every: 90d\nMore text.\n", "Intro text.\nreview_every: 30d\nMore text.\n", [{ old: "\nIntro text.\nreview_every: 90d\n", new: "\nIntro text.\nreview_every: 30d\n" }]);
    check("Steps follow.\n- one\n- two\n", "Steps follow.\n- one\n- three\n", [{ old: "\nSteps follow.\n- one\n- two\n", new: "\nSteps follow.\n- one\n- three\n" }]);
    check("# Title\n\nsee below\n  indented: x\n", "# Title\n\nsee below\n  indented: y\n", [{ old: "\nsee below\n  indented: x\n", new: "\nsee below\n  indented: y\n" }]);
  });

  it("that line comes before any `---` it holds, so it can't match across the frontmatter's closing fence", () => {
    // "\nx: 1\n---\na\n" could be the frontmatter's last line, its fence and the body's first line.
    check("a\nc\nx: 1\n---\na\n", "a\nc\nx: 1\n---\nb\n", [{ old: "\nc\nx: 1\n---\na\n", new: "\nc\nx: 1\n---\nb\n" }], {
      fm: "---\nid: p\nx: 1\n---\n",
      result: "a\nc\nx: 1\n---\nb\n",
    });
  });

  it("widens toward the nearer line the frontmatter can't have", () => {
    // Below the list's last item, not up through the list, its heading and the intro.
    check("Intro.\n\n## List\n- a\n- b\n- c\nAfter the list.\n", "Intro.\n\n## List\n- a\n- b\n- C\nAfter the list.\n", [{ old: "\n- c\nAfter the list.\n", new: "\n- C\nAfter the list.\n" }]);
    // Not below a `---` it holds: that line would come first.
    check("Prose.\n---\nMore.\n", "Prose.\n***\nMore.\n", [{ old: "\nProse.\n---\n", new: "\nProse.\n***\n" }]);
  });

  it("widening for uniqueness doesn't go up past a `---` while it can go down", () => {
    // Up would put the `---` first and lose the anchor; the line below makes it unique.
    check("- a\n---\nstep\nb\nstep\nc\n", "- a\n---\nSTEP\nb\nstep\nc\n", [{ old: "\nstep\nb\n", new: "\nSTEP\nb\n" }]);
    check("- See [restricted page].\n---\nstep\nb\nstep\nc\n", "- See [restricted page].\n---\nSTEP\nb\nstep\nc\n", [{ old: "\nstep\nb\n", new: "\nSTEP\nb\n" }]);
  });

  it("a last line without a line break doesn't anchor: its old would match the start of a longer line", () => {
    // "\nstatus" alone would match the frontmatter's "status: canonical".
    check("Intro.\n\nstatus", "Intro.\n\nstatuses", [{ old: "\nIntro.\n\nstatus", new: "\nIntro.\n\nstatuses" }], {
      fm: "---\nid: p\nstatus: canonical\n---\n",
      result: "Intro.\n\nstatuses",
    });
  });

  it("extraContext never puts a `---` before the line that anchors the edit", () => {
    expect(editsFor("Intro\n---\nbar\n", "Intro\n---\nbaz\n", { extraContext: 1 })).toEqual({ kind: "edits", edits: [{ old: "\nbar\n", new: "\nbaz\n" }] });
  });

  it("when one edit's new text holds the next one's old text, they become one", () => {
    check("p\nm\nn\nq\n", "q\nm\nn\nz\n", [{ old: "\np\nm\nn\nq\n", new: "\nq\nm\nn\nz\n" }], { fm: "---\nid: p\n---\n", result: "q\nm\nn\nz\n" });
  });

  it("two changes apart stay two edits, so the lines between them are left alone", () => {
    check("a\nb\nc\nd\ne\n", "A\nb\nc\nd\nE\n", [
      { old: "\na\n", new: "\nA\n" },
      { old: "\ne\n", new: "\nE\n" },
    ]);
  });

  it("past 1,000 lines deleted or added, the changed middle goes as one exact edit", () => {
    const page = (changed: (i: number) => boolean) => Array.from({ length: 1201 }, (_, i) => (changed(i) ? `LINE ${i}` : `line ${i}`)).join("\n") + "\n";
    const loaded = page(() => false);
    const middle = (text: string) => "\n" + text.split("\n").slice(1, 1200).join("\n") + "\n";
    // 400 lines changed, so 800 deleted or added: under the bound, an edit each.
    const few = editsFor(loaded, page((i) => i % 2 === 1 && i < 800));
    expect(few.kind === "edits" && few.edits.length).toBe(400);
    // 600 changed, 1,200: over it. Lines 1 to 1199, from the first change to the last.
    const many = page((i) => i % 2 === 1);
    const r = editsFor(loaded, many);
    expect(r).toEqual({ kind: "edits", edits: [{ old: middle(loaded), new: middle(many) }] });
    expect(applyInOrder("---\nid: p\n---\n" + loaded, r.kind === "edits" ? r.edits : [])).toBe("---\nid: p\n---\n" + many);
  });

  it("a CRLF page keeps CRLF, in the edit and around it", () => {
    check("a\r\nb\r\nc\r\n", "a\nB\nc\n", [{ old: "\nb\r\n", new: "\nB\r\n" }], { fm: "---\r\nid: p\r\n---\r\n", result: "a\r\nB\r\nc\r\n" });
  });

  it("a page with lone CRs keeps them", () => {
    check("a\rb\rc\r", "a\nB\nc\n", [{ old: "\rb\r", new: "\rB\r" }], { fm: "---\nid: p\n---\n", result: "a\rB\rc\r" });
  });

  it("a new empty line after a lone CR doesn't merge into it (CR then LF reads as one break)", () => {
    check("a\rb\nc\n", "a\n\nb\nc\n", [{ old: "\na\r", new: "\na\r\n\n" }], { fm: "---\nid: p\n---\n", result: "a\r\n\nb\nc\n" });
  });

  it("an unchanged line keeps its own ending on a page of mixed endings", () => {
    check("a\r\nb\nc\r\nd\r\n", "a\nb\nC\nd\n", [{ old: "\nc\r\n", new: "\nC\r\n" }]);
  });

  it("adds and removes the final newline", () => {
    // "b" has no line break, so it doesn't anchor alone: "a" comes too.
    check("a\nb", "a\nb\n", [{ old: "\na\nb", new: "\na\nb\n" }], { fm: "---\nid: p\n---\n", result: "a\nb\n" });
    check("a\nb\n", "a\nb", [{ old: "\nb\n", new: "\nb" }], { fm: "---\nid: p\n---\n", result: "a\nb" });
  });

  it("extraContext widens every edit by that many lines on each side", () => {
    expect(editsFor("a\nb\nc\nd\ne\n", "a\nb\nC\nd\ne\n", { extraContext: 1 })).toEqual({ kind: "edits", edits: [{ old: "\nb\nc\nd\n", new: "\nb\nC\nd\n" }] });
  });
});

describe("editsFor: nothing changed, or nothing to anchor on", () => {
  it.each([
    ["a\nb\n", "a\nb\n"],
    ["a\r\nb\r\n", "a\nb\n"],
    ["a\rb\r", "a\nb\n"],
    ["", ""],
    ["\n", "\n\n"],
  ])("%j edited to %j is unchanged", (loaded, edited) => {
    expect(editsFor(loaded, edited)).toEqual({ kind: "unchanged" });
  });

  it("text for a page with an empty body is an append", () => {
    expect(editsFor("", "Hello\n")).toEqual({ kind: "append", text: "Hello\n" });
    expect(editsFor("\n\n", "Hello")).toEqual({ kind: "append", text: "Hello" });
  });
});

describe("editsFor: the placeholder for a hidden link is never sent", () => {
  it("refuses a change to a line that holds it", () => {
    expect(editsFor("See [restricted page] for keys.\nNext\n", "See [restricted page] for the keys.\nNext\n")).toEqual({ kind: "refused", reason: PLACEHOLDER_CHANGED });
  });

  it("refuses a line that adds it", () => {
    expect(editsFor("a\nb\n", "a\n[restricted page]\nb\n")).toEqual({ kind: "refused", reason: PLACEHOLDER_CHANGED });
    expect(editsFor("", "[restricted page]\n")).toEqual({ kind: "refused", reason: PLACEHOLDER_CHANGED });
  });

  it("refuses when the only context that makes the edit unique holds it", () => {
    expect(editsFor("[restricted page] one\nsame\n[restricted page] two\nsame\n", "[restricted page] one\nsame\n[restricted page] two\nSAME\n")).toEqual({
      kind: "refused",
      reason: PLACEHOLDER_CONTEXT,
    });
  });

  it("refuses when joining two edits would take in a line that holds it", () => {
    expect(editsFor("p\nm\n[restricted page]\nq\n", "q\nm\n[restricted page]\nz\n")).toEqual({ kind: "refused", reason: PLACEHOLDER_CONTEXT });
  });

  it("takes an edit away from it, with context that avoids it", () => {
    check("Intro\nSee [restricted page].\nOther\nEnd\n", "Intro\nSee [restricted page].\nAnother\nEnd\n", [{ old: "\nOther\n", new: "\nAnother\n" }]);
    // Widening goes the other way round the placeholder.
    check("x\n[restricted page]\nx\nend\n", "x\n[restricted page]\nX\nend\n", [{ old: "\nx\nend\n", new: "\nX\nend\n" }]);
  });
});

describe("proposeChange", () => {
  const twice = Object.assign(new Error("edit 1: `old` text matches more than once; include more context"), { code: "invalid" });

  it("sends again with more context while the server finds an old twice, then gives up", async () => {
    const sent: unknown[] = [];
    const send = async (change: unknown) => {
      sent.push(change);
      throw twice;
    };
    await expect(proposeChange("a\nb\nc\nd\ne\nf\ng\nh\ni\n", "a\nb\nc\nd\nE\nf\ng\nh\ni\n", send)).rejects.toBe(twice);
    expect(sent.map((c) => (c as { edits: { old: string }[] }).edits[0]!.old)).toEqual(["\ne\n", "\nd\ne\nf\n", "\nc\nd\ne\nf\ng\n", "\na\nb\nc\nd\ne\nf\ng\nh\ni\n"]);
  });

  it("doesn't send the same edit again when more context can't change it", async () => {
    let sends = 0;
    await expect(
      proposeChange("a\n", "b\n", async () => {
        sends++;
        throw twice;
      }),
    ).rejects.toBe(twice);
    expect(sends).toBe(1);
  });

  it("says why when a body with no anchoring line, sent whole, still matches twice", async () => {
    // Only list items: nothing tells it from frontmatter, so it goes whole, marked as such.
    expect(editsFor("- a\n- b\n", "- a\n- c\n")).toEqual({ kind: "edits", edits: [{ old: "\n- a\n- b\n", new: "\n- a\n- c\n" }], unanchored: true });
    let sends = 0;
    const run = proposeChange("- a\n- b\n", "- a\n- c\n", async () => {
      sends++;
      throw twice;
    });
    await expect(run).rejects.toBeInstanceOf(EditRefused);
    await expect(run).rejects.toThrow(UNANCHORED);
    expect(sends).toBe(1);
  });

  it("refuses what it won't send, and returns what the server opened", async () => {
    await expect(proposeChange("a\n", "a\n", async () => 1)).rejects.toThrow(NOTHING_CHANGED);
    await expect(proposeChange("a\n", "b\n", async () => 7)).resolves.toBe(7);
  });
});

describe("applyInOrder: the server's rules", () => {
  it("applies in order, each old exactly once, and refuses otherwise", () => {
    expect(applyInOrder("a b c", [{ old: "b", new: "B" }])).toBe("a B c");
    expect(applyInOrder("a b b", [{ old: "b", new: "B" }])).toBeNull();
    expect(applyInOrder("a b c", [{ old: "z", new: "B" }])).toBeNull();
    expect(applyInOrder("a b c", [{ old: "", new: "B" }])).toBeNull();
    expect(applyInOrder("p q", [{ old: "p", new: "q" }, { old: "q", new: "z" }])).toBeNull();
  });
});
