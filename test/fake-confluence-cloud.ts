import { png } from "./image-fixtures.js";

// Confluence Cloud, as `docsworth import confluence:…` asks it: v2 for spaces, pages, attachments and
// restrictions, v1 for search, people, downloads and the older restrictions. The shapes are real ones',
// read from public Confluence Cloud sites on 2026-12-31, with names made up. It holds what was sent to each host, so a test can say where the credentials went.

export interface FakePage {
  id: string;
  title: string;
  body?: string;
  parent?: string;
  type?: "page" | "folder" | "whiteboard" | "database" | "embed";
  status?: "current" | "archived";
  live?: boolean;
  labels?: { name: string; prefix?: string }[];
  /** What v2 answers of its restrictions: a state, or a status in its place. */
  state?: string | number;
  /** What v1 does: whom it's restricted to, or a status in its place. */
  only?: string[] | number;
  files?: { id: string; title: string; mediaType?: string; fileSize?: number; bytes?: Buffer }[];
  position?: number;
  /** The space it's in now, where that isn't this one any more. */
  space?: string;
}
export interface FakeSite {
  key?: string;
  nodes: FakePage[];
  /** Pages of other spaces: `KEY/Title` → id. */
  elsewhere?: Record<string, string>;
  /** Those pages, and what they're under, for who asks for one by its id. */
  far?: FakePage[];
  /** Blog posts, by title. */
  blog?: string[];
  /** Those of them that are restricted. */
  shutBlog?: string[];
  /** And those that are in another space now. */
  goneBlog?: string[];
  users?: Record<string, string>;
  /** Answers in place of the fake's own, by path: the first whose start matches, unless it gives none. */
  instead?: Record<string, (url: URL, times: number) => Response | Promise<Response> | undefined>;
  pageSize?: number;
  /** The address the site gives as its own, where that's another than it's asked at; "" for none. */
  web?: string;
  /** Another key the space goes by. */
  alias?: string;
  /** Told of each request once it's been answered, so that the site can change while it's read. */
  late?: (url: URL) => void;
}
export interface Sent {
  url: string;
  host: string;
  path: string;
  method: string;
  authorization: string | null;
  redirect: string | undefined;
}

export const SITE = "https://acme.atlassian.net";
export const MEDIA = "https://api.media.atlassian.com";
export const CREDENTIALS = { baseUrl: SITE, email: "ada@example.com", token: "s3cret-token-value" };
export const AUTHORIZATION = `Basic ${Buffer.from("ada@example.com:s3cret-token-value").toString("base64")}`;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const missing = (id: string) => json({ errors: [{ status: 404, code: "NOT_FOUND", title: `Cannot find a page with id [${id}]`, detail: null }] }, 404);
const SPACE_ID = "3145730";

export function fakeConfluence(site: FakeSite, origin = SITE) {
  const sent: Sent[] = [];
  const key = site.key ?? "ENG";
  const nodes = new Map([...site.nodes, ...(site.far ?? [])].map((n) => [n.id, n]));
  const typeOf = (n: FakePage) => n.type ?? "page";
  const shape = (n: FakePage) => {
    const parent = n.parent ? nodes.get(n.parent) : undefined;
    return {
      parentType: n.parent ? (parent ? typeOf(parent) : "page") : null,
      parentId: n.parent ?? null,
      ownerId: "557058:aaaa",
      createdAt: "2026-06-30T15:44:56.081Z",
      version: { number: 4, message: "", minorEdit: false, authorId: "557058:aaaa", createdAt: "2026-09-04T14:48:05.584Z", ncsStepVersion: null },
      position: n.position ?? 0,
      spaceId: n.space ?? SPACE_ID,
      status: n.status ?? "current",
      ...(n.live ? { subtype: "live" } : {}),
      title: n.title,
      id: n.id,
      _links: { webui: `/spaces/${key}/pages/${n.id}`, tinyui: "/x/BIAv" },
    };
  };
  const base = site.web === "" ? {} : { base: site.web ?? `${origin}/wiki` };
  /** A listing a page at a time, each next one named by a cursor in a link, as v2 and v1 both do. */
  const listing = (url: URL, all: unknown[]) => {
    const size = site.pageSize ?? 250;
    const from = Number(url.searchParams.get("cursor")?.replace("at-", "") ?? 0);
    const more = from + size < all.length;
    return json({ results: all.slice(from, from + size), _links: { ...(more ? { next: `${url.pathname}?limit=${size}&cursor=at-${from + size}` } : {}), ...base } });
  };
  const times = new Map<string, number>();

  const answer = (url: URL): Response | Promise<Response> => {
    const p = url.pathname;
    for (const [start, instead] of Object.entries(site.instead ?? {})) {
      if (!p.startsWith(start)) continue;
      times.set(start, (times.get(start) ?? 0) + 1);
      const answer = instead(url, times.get(start)!);
      if (answer) return answer;
    }
    if (url.origin === MEDIA) {
      const file = site.nodes.flatMap((n) => n.files ?? []).find((f) => p === `/file/${f.id}/binary`);
      return file ? new Response(new Uint8Array(file.bytes ?? png()), { headers: { "content-type": file.mediaType ?? "image/png" } }) : new Response("", { status: 404 });
    }
    if (p === "/wiki/api/v2/spaces") {
      const asked = (url.searchParams.get("keys") ?? "").toLowerCase();
      const known = [key, ...Object.keys(site.elsewhere ?? {}).map((k) => k.split("/")[0]!)];
      return json({ results: [...new Set(known)].filter((k) => k.toLowerCase() === asked).map((k) => ({ name: k === key ? "Engineering" : k, key: k, id: k === key ? SPACE_ID : `9${[...k].map((c) => c.charCodeAt(0)).join("")}`, type: "global", homepageId: "1", currentActiveAlias: k === key ? (site.alias ?? k) : k, status: "current", _links: { webui: `/spaces/${k}` } })), _links: base });
    }
    if (p === `/wiki/api/v2/spaces/${SPACE_ID}/pages`) {
      const statuses = url.searchParams.getAll("status");
      return listing(url, site.nodes.filter((n) => typeOf(n) === "page" && !n.space && (!statuses.length || statuses.includes(n.status ?? "current"))).map((n) => ({ ...shape(n), body: {} })));
    }
    if (p === "/wiki/api/v2/pages") {
      const title = url.searchParams.get("title");
      const at = Object.entries(site.elsewhere ?? {}).filter(([k]) => `9${[...k.split("/")[0]!].map((c) => c.charCodeAt(0)).join("")}` === url.searchParams.get("space-id") && k.slice(k.indexOf("/") + 1) === title);
      return json({ results: at.map(([, id]) => ({ id, title, status: "current" })), _links: base });
    }
    let m = /^\/wiki\/api\/v2\/(page|folder|whiteboard|database|embed)s\/(\d+)(?:\/(restriction-state|attachments|labels))?$/.exec(p);
    if (m) {
      const n = nodes.get(m[2]!);
      if (!n || typeOf(n) !== m[1]) return missing(m[2]!);
      if (m[3] === "restriction-state") return typeof n.state === "number" ? json({ errors: [{ status: n.state, code: "ERROR", title: "Error", detail: null }] }, n.state) : json({ state: n.state ?? "OPEN" });
      if (m[3] === "attachments") return listing(url, (n.files ?? []).map((f) => ({ mediaType: f.mediaType ?? "image/png", fileSize: f.fileSize ?? (f.bytes ?? png()).length, title: f.title, id: f.id, status: "current", pageId: n.id, downloadLink: `/rest/api/content/${n.id}/child/attachment/${f.id}/download`, _links: {} })));
      const labels = (n.labels ?? []).map((l, i) => ({ id: String(i), prefix: "global", ...l }));
      if (m[3] === "labels") return listing(url, labels);
      return json({ ...shape(n), ...(m[1] === "page" ? { body: url.searchParams.get("body-format") === "storage" ? { storage: { representation: "storage", value: n.body ?? "" } } : {}, labels: { results: labels.slice(0, 50), meta: { hasMore: labels.length > 50 }, _links: {} } } : { type: m[1] }) });
    }
    m = /^\/wiki\/api\/v2\/blogposts\/77(\d+)(\/restriction-state)?$/.exec(p);
    const post = m && site.blog?.[Number(m[1])];
    if (m && post !== undefined) return json(m[2] ? { state: site.shutBlog?.includes(post!) ? "VIEW_RESTRICTED" : "OPEN" } : { id: `77${m[1]}`, title: post, status: "current", spaceId: site.goneBlog?.includes(post!) ? "555" : SPACE_ID, _links: {} });
    m = /^\/wiki\/rest\/api\/content\/(\d+)\/restriction\/byOperation\/read$/.exec(p);
    if (m) {
      const n = nodes.get(m[1]!);
      if (!n) return missing(m[1]!);
      if (typeof n.only === "number") return json({ statusCode: n.only, message: "Error" }, n.only);
      const people = (n.only ?? []).map((name) => ({ type: "group", name }));
      return json({ operation: "read", restrictions: { user: { results: [], start: 0, limit: 25, size: 0 }, group: { results: people, start: 0, limit: 25, size: people.length } }, _links: base });
    }
    m = /^\/wiki\/rest\/api\/content\/\d+\/child\/attachment\/(att\d+)\/download$/.exec(p);
    if (m) return new Response(null, { status: 302, headers: { location: `${MEDIA}/file/${m[1]}/binary?token=media-token&name=x` } });
    if (p === "/wiki/rest/api/search") {
      const up = (n: FakePage): FakePage[] => (n.parent && nodes.get(n.parent) ? [...up(nodes.get(n.parent)!), nodes.get(n.parent)!] : []);
      return listing(url, [
        ...site.nodes.filter((n) => typeOf(n) !== "page").map((n) => ({ content: { id: n.id, type: n.type, status: "current", title: n.title, ancestors: up(n).map((a) => ({ id: a.id, title: a.title })) }, title: n.title })),
        ...(site.blog ?? []).map((title, i) => ({ content: { id: `77${i}`, type: "blogpost", status: "current", title, ancestors: [] }, title })),
      ]);
    }
    if (p === "/wiki/rest/api/user/bulk") return json({ results: url.searchParams.getAll("accountId").flatMap((id) => (site.users?.[id] ? [{ type: "known", accountId: id, accountType: "atlassian", email: "", publicName: "x", displayName: site.users[id] }] : [])), start: 0, limit: 100, size: 1, _links: base });
    return json({ statusCode: 404, message: `fake: nothing at ${p}` }, 404);
  };

  const fetch = async (u: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(u);
    sent.push({ url: u, host: url.host, path: url.pathname, method: init.method ?? "GET", authorization: new Headers(init.headers).get("authorization"), redirect: init.redirect });
    const res = await answer(url);
    site.late?.(url);
    return res;
  };
  return { fetch, sent, paths: () => sent.map((s) => s.path) };
}
