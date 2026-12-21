import { describe, expect, it } from "vitest";
import { isBrowserToken, isPersonalToken, parseInvite, parsePairing, PERSONAL_TOKEN_RE, SERVE_TOKEN_RE, serverOrigin, teamOrigin, TOKEN_RE } from "../src/link.js";

// What the web app and the extension read from what a person pastes, or from where they are:
// a local server's token, a person's token on a team server, a team server's origin, and an
// invite link (team mode, R7, R29, R30).

const SERVE = `${"s".repeat(40)}-_x`; // 43 characters, the shape of `docsworth serve`'s token
const ID = "AbCdEf012-_z"; // 12
const SECRET = `${"p".repeat(41)}-_`; // 43
const PERSONAL = `dwp_${ID}_${SECRET}`;
const CODE = "AbCdEfGhIjKlMnOp01-_xy"; // 22

describe("a token, by its shape", () => {
  it("is the server's (43 characters) or a person's (dwp_, a 12-character id and a 43-character secret)", () => {
    expect(TOKEN_RE.test(SERVE)).toBe(true);
    expect(TOKEN_RE.test(PERSONAL)).toBe(true);
    expect(SERVE_TOKEN_RE.test(SERVE)).toBe(true);
    expect(SERVE_TOKEN_RE.test(PERSONAL)).toBe(false);
    expect(PERSONAL_TOKEN_RE.test(PERSONAL)).toBe(true);
    expect(PERSONAL_TOKEN_RE.test(SERVE)).toBe(false);
    expect(isPersonalToken(PERSONAL)).toBe(true);
    expect(isPersonalToken(SERVE)).toBe(false);
  });

  it("refuses anything a length off, another prefix, or with a character outside base64url", () => {
    for (const bad of [
      SERVE.slice(1),
      `${SERVE}a`,
      `dwp_${ID.slice(1)}_${SECRET}`,
      `dwp_${ID}a_${SECRET}`,
      `dwp_${ID}_${SECRET.slice(1)}`,
      `dwp_${ID}_${SECRET}a`,
      `dwx_${ID}_${SECRET}`,
      `DWP_${ID}_${SECRET}`,
      `dwp_${ID}-${SECRET}`,
      ` ${PERSONAL}`,
      `${PERSONAL}\n`,
      `dwp_${ID}_${SECRET.slice(1)}=`,
      `dwp_${ID.slice(1)}._${SECRET}`,
      "",
    ]) {
      expect(TOKEN_RE.test(bad), bad).toBe(false);
      expect(isPersonalToken(bad), bad).toBe(false);
    }
  });

  it("keeps a pasted link or token to a local server's: a person's token is never pasted, only claimed", () => {
    expect(parsePairing(SERVE)).toEqual({ token: SERVE });
    expect(parsePairing(PERSONAL)).toBeNull();
    expect(parsePairing(`http://127.0.0.1:4747/#t=${PERSONAL}`)).toBeNull();
  });
});

describe("a team server's origin", () => {
  it("is https, as an origin: a trailing slash or the default port is the same origin", () => {
    expect(teamOrigin("https://docs.example.com")).toBe("https://docs.example.com");
    expect(teamOrigin(" https://docs.example.com/ ")).toBe("https://docs.example.com");
    expect(teamOrigin("https://Docs.Example.COM:443/")).toBe("https://docs.example.com");
    expect(teamOrigin("https://kb.tail1234.ts.net:8443")).toBe("https://kb.tail1234.ts.net:8443");
    expect(teamOrigin("https://localhost:8443/")).toBe("https://localhost:8443");
  });

  it("refuses http anywhere, credentials, a path, a query or a fragment", () => {
    for (const bad of [
      "http://docs.example.com",
      "http://127.0.0.1:4747",
      "https://user:pw@docs.example.com",
      "https://user@docs.example.com",
      "https://docs.example.com/r/one/",
      "https://docs.example.com/?x=1",
      "https://docs.example.com/#i=x",
      "ftp://docs.example.com",
      "javascript:alert(1)",
      "docs.example.com",
      "",
    ])
      expect(teamOrigin(bad), bad).toBeNull();
  });

  it("leaves the local server's address as it was: http on 127.0.0.1 only", () => {
    expect(serverOrigin("https://docs.example.com")).toBeNull();
    expect(serverOrigin("https://127.0.0.1:4747")).toBeNull();
    expect(serverOrigin("http://localhost:4747")).toBe("http://127.0.0.1:4747");
  });
});

describe("an invite link", () => {
  it("is the team origin and a 22-character code, as `service invite` prints it", () => {
    expect(parseInvite(`https://docs.example.com/#i=${CODE}`)).toEqual({ origin: "https://docs.example.com", code: CODE });
    expect(parseInvite(`  https://kb.tail1234.ts.net:8443/#i=${CODE}\n`)).toEqual({ origin: "https://kb.tail1234.ts.net:8443", code: CODE });
    expect(parseInvite(`https://docs.example.com#i=${CODE}`)).toEqual({ origin: "https://docs.example.com", code: CODE });
  });

  it("refuses http, a path or query, credentials, another fragment, or a code that isn't 22 characters", () => {
    for (const bad of [
      `http://docs.example.com/#i=${CODE}`,
      `http://127.0.0.1:4747/#i=${CODE}`,
      `https://docs.example.com/r/one/#i=${CODE}`,
      `https://docs.example.com/?x=1#i=${CODE}`,
      `https://user:pw@docs.example.com/#i=${CODE}`,
      `https://docs.example.com/#t=${CODE}`,
      `https://docs.example.com/#c=${CODE}`,
      `https://docs.example.com/#i=${CODE.slice(1)}`,
      `https://docs.example.com/#i=${CODE}a`,
      `https://docs.example.com/#i=${CODE.slice(1)}=`,
      `https://docs.example.com/#i=${CODE}&x`,
      "https://docs.example.com/",
      CODE,
      "",
    ])
      expect(parseInvite(bad), bad).toBeNull();
  });
});

describe("the hand-off's message (isBrowserToken)", () => {
  it("takes a serve token or null, and never a person's: a hand-off is local mode's", () => {
    expect(isBrowserToken({ kind: "docsworth-browser-token", token: SERVE })).toBe(true);
    expect(isBrowserToken({ kind: "docsworth-browser-token", token: null })).toBe(true);
    expect(isBrowserToken({ kind: "docsworth-browser-token", token: PERSONAL })).toBe(false);
  });
});
