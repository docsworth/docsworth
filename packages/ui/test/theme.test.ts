import { afterEach, describe, expect, it } from "vitest";
import { applyTheme } from "../src/theme.js";

afterEach(() => void document.head.replaceChildren());

describe("the reader's theme", () => {
  it("takes the bars a phone draws round the app with it: the system's, or the one chosen", () => {
    const bars = (["light", "dark"] as const).map((theme) => Object.assign(document.createElement("meta"), { name: "theme-color", content: theme }));
    bars.forEach((m) => (m.dataset.for = m.content));
    document.head.append(...bars);
    const root = document.createElement("html");
    const media = (choice: Parameters<typeof applyTheme>[0]) => (applyTheme(choice, root), [root.getAttribute("data-theme"), ...bars.map((m) => m.media)]);
    expect(media("dark")).toEqual(["dark", "not all", "all"]);
    expect(media("light")).toEqual(["light", "all", "not all"]);
    expect(media("system")).toEqual([null, "(prefers-color-scheme: light)", "(prefers-color-scheme: dark)"]);
  });
});
