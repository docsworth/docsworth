import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlsoSaid } from "../src/components/also-said.js";
import type { StillSaid } from "../src/types.js";

// Once a change is saved: the pages that still say a value it replaced.

const root = document.createElement("div");
document.body.appendChild(root);
afterEach(() => render(null, root));

const LATENCY = { id: "rb-latency", title: "API latency", snippet: "If a merchant is over the limit of 100 requests per second, see the guide." };
const SERVICE = { id: "svc-api", title: "Payments <b>API</b>", snippet: "Set MAX_BATCH=100 and *_max: 100 <b>first</b>." };
const said = (s: StillSaid, navigate = vi.fn()) => {
  render(<AlsoSaid said={s} navigate={navigate} />, root);
  return root.textContent!.replace(/\s+/g, " ").trim();
};

describe("AlsoSaid", () => {
  it("gives each page's title, as a link that opens it, and its line as the server sends it, which is text", () => {
    const navigate = vi.fn();
    expect(said({ also_said_in: [LATENCY, SERVICE] }, navigate)).toBe(
      "The old value is still on other pages. Where it's the same thing, change it there too.API latency: If a merchant is over the limit of 100 requests per second, see the guide.Payments <b>API</b>: Set MAX_BATCH=100 and *_max: 100 <b>first</b>.",
    );
    const links = [...root.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/p/rb-latency", "/p/svc-api"]);
    links[1]!.click();
    expect(navigate).toHaveBeenCalledWith("/p/svc-api");
  });

  it("says how many it doesn't name, and how to find them", () => {
    expect(said({ also_said_in: [LATENCY], also_said_in_others: 2 })).toMatch(/still on another page\..*It's on 2 more pages too: search for it to see which\.$/);
    expect(said({ also_said_in_others: 1 })).toBe("The old value is still on 1 other page: search for it to see which.");
  });

  it("says nothing where there's none", () => {
    expect(said({})).toBe("");
  });
});
