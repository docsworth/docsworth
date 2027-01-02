import { describe, expect, it } from "vitest";
import { type Details, detailProblems, detailsOf, fieldChanges } from "../src/components/details.js";

// The edit screen's Details form: what it sends of the five fields, and what it won't send.

const LOADED: Details = detailsOf({ title: "Deploy to production", type: "runbook", status: "canonical", review_every: "90d", description: "Ship a service." });

describe("fieldChanges", () => {
  it("never sends where its truth lives from a view it's hidden in, whatever the form holds", () => {
    const loaded = detailsOf({ title: "T", type: "guide", status: "canonical", review_every: "90d", source_of_truth: "[restricted page]" });
    expect(fieldChanges(loaded, { ...loaded, source_of_truth: "page" }, { truthLocked: true })).toEqual({});
    expect(fieldChanges(loaded, { ...loaded, source_of_truth: "page" })).toEqual({ source_of_truth: "page" });
  });

  it("sends nothing when nothing changed", () => {
    expect(fieldChanges(LOADED, { ...LOADED })).toEqual({});
  });

  it("sends each changed field, and only those", () => {
    expect(fieldChanges(LOADED, { ...LOADED, status: "deprecated", review_every: "30d" })).toEqual({ status: "deprecated", review_every: "30d" });
    expect(fieldChanges(LOADED, { ...LOADED, type: "guide", title: "Deploying" })).toEqual({ title: "Deploying", type: "guide" });
  });

  it("trims what was typed, so spaces alone aren't a change", () => {
    expect(fieldChanges(LOADED, { ...LOADED, title: "  Deploy to production " })).toEqual({});
    expect(fieldChanges(LOADED, { ...LOADED, title: " Deploying " })).toEqual({ title: "Deploying" });
    expect(fieldChanges(LOADED, { ...LOADED, description: "Ship a service. " })).toEqual({});
  });

  it("removes a description that was emptied, and sends none for a page that had none", () => {
    expect(fieldChanges(LOADED, { ...LOADED, description: "  " })).toEqual({ description: null });
    const none = detailsOf({ ...LOADED, description: null });
    expect(none.description).toBe("");
    expect(fieldChanges(none, { ...none })).toEqual({});
    expect(fieldChanges(none, { ...none, description: "New." })).toEqual({ description: "New." });
  });

  it("shows a description written over several lines as one, and doesn't send it untouched (self-review)", () => {
    const multi = detailsOf({ ...LOADED, description: "Restart the workers.\nThen drain the queue.\n" });
    expect(multi.description).toBe("Restart the workers. Then drain the queue.");
    expect(fieldChanges(multi, { ...multi })).toEqual({});
  });

  it("never sends a description the reader saw redacted", () => {
    expect(fieldChanges(LOADED, { ...LOADED, description: "Mine now." }, { descriptionLocked: true })).toEqual({});
    expect(fieldChanges(LOADED, { ...LOADED, description: "", status: "draft" }, { descriptionLocked: true })).toEqual({ status: "draft" });
  });

  it("never sends a title the reader saw redacted", () => {
    expect(fieldChanges(LOADED, { ...LOADED, title: "Mine now.", status: "draft" }, { titleLocked: true })).toEqual({ status: "draft" });
  });
});

describe("detailProblems", () => {
  const problems = (change: Partial<Details>, loaded = LOADED) => detailProblems(fieldChanges(loaded, { ...loaded, ...change }));

  it("has none for what the server takes", () => {
    expect(problems({})).toEqual([]);
    expect(problems({ description: "" })).toEqual([]);
  });

  it.each([
    [{ title: "  " }, "A title is needed."],
    [{ title: "x".repeat(201) }, "The title is over 200 characters."],
    [{ description: "x".repeat(281) }, "The description is over 280 characters."],
    [{ review_every: "0d" }, "Review every needs a number from 1 to 9999."],
    [{ review_every: "d" }, "Review every needs a number from 1 to 9999."],
    [{ review_every: "10000d" }, "Review every needs a number from 1 to 9999."],
    // What the server refuses too, said before anything is sent (self-review).
    [{ title: "Deploy\tprod" }, "The title holds a tab or a control character, which can't be saved."],
    [{ description: "See\u0085this" }, "The description holds a tab or a control character, which can't be saved."],
    [{ title: "See [restricted page]" }, "The title can't hold [restricted page], which stands in for a link you can't see."],
  ])("says what's wrong with %j", (change, problem) => {
    expect(problems(change as Partial<Details>)).toEqual([problem]);
  });

  it("says nothing of a value the page already has and that isn't being changed, however long (Codex branch review)", () => {
    const long = detailsOf({ ...LOADED, title: "t".repeat(250), description: "d".repeat(400) });
    expect(problems({}, long)).toEqual([]);
    expect(problems({ status: "deprecated" }, long)).toEqual([]);
    expect(problems({ description: "d".repeat(401) }, long)).toEqual(["The description is over 280 characters."]);
  });
});
