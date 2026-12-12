// Docsworth's shared UI, used by the web app (packages/web) and the browser extension.
export { DocsworthClient, DocsworthError, PROTOCOL_VERSION, type ClientOptions } from "./client.js";
export { pageRoute, renderMarkdown, resolveRelative, type RenderOptions } from "./markdown.js";
export { hashFor, hashTarget, type Target } from "./headings.js";
export { type AttachmentResponse, type LoadAttachment } from "./attachments.js";
export * from "./types.js";
export { Bar, CitableBadge, ErrorNotice, Link, type Navigate, PageMeta, SlaBadge, StaleTable, TeamBars, ThemeToggle, Tiles } from "./components/basics.js";
export { AppendForm, CaptureForm, type DraftInput, PrDone, VerifyAction, writeBlocked } from "./components/forms.js";
export { type Call, Loaded, useCall } from "./components/call.js";
export { GRAPH_LIMIT, layout, LinkGraph, teamColors } from "./components/graph.js";
export { headingsIn, PageDetails, type PageHeading, PageView, plainSnippet, Prose, ResultList, SearchBox } from "./components/pages.js";
export { Breadcrumbs, type CurrentPage, foldersOf, Sidebar } from "./components/nav.js";
export { Contents, type HistoryEntry, MirrorRail, PageRail } from "./components/rail.js";
export { pagesHref, type PagesFilter, PagesTable } from "./components/listing.js";
export { applyTheme, nextTheme, savedTheme, saveTheme, THEME_KEY, type ThemeChoice } from "./theme.js";
export { listVisiblePages, QuickOpen, type QuickPage } from "./components/quick-open.js";
export { Highlighted, PAGE_TYPES, resultHref, SearchPage, type SearchParams, searchHref, searchParams } from "./components/search.js";
export { fuzzyMatch, rangesOf, rankPages } from "./fuzzy.js";
export { headingIdFor, usableMarks } from "./search.js";
