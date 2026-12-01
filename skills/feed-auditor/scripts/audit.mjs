#!/usr/bin/env node
// Feed Auditor — zero-dependency Node 18+ script.
// Publisher-side RSS 2.0 / Atom 1.0 / JSON Feed 1.1 health audit: fetches the
// real feed (or discovers it from a homepage), then checks the silent-failure
// classes that make readers drop posts without telling anyone — duplicate
// GUIDs, broken/future dates, missing self-links, encoding lies, stale items,
// undiscoverable feeds — scored /100 with JSON evidence.
//
// Usage:
//   node scripts/audit.mjs <feed-url | homepage-url | local-file> [options]
// Options:
//   --discover            Treat target as a homepage: find <link rel="alternate">
//                         feed links and audit the discovered feed
//   --feed-index <n>      Which discovered feed to audit (default 0)
//   --homepage <url>      Also verify this homepage advertises the audited feed
//   --check-enclosures    HEAD-check every enclosure URL (default: presence only)
//   --json [path]         Write JSON evidence to path (or print JSON if no path)
//   --now YYYY-MM-DD      Reference date for future/stale checks (default: today)
//   --stale-days <n>      Newest item older than this = stale feed (default 90)
//   --timeout <ms>        Per-fetch timeout (default 20000)
//   --help                Show this help
// Exit codes: 0 = no critical findings, 1 = critical findings present, 2 = usage error.

import { readFileSync, existsSync, statSync, writeFileSync } from "node:fs";
import { dirname, basename, resolve, join } from "node:path";

const VERSION = "1.0.0";
const UA = `FeedAuditor/${VERSION} (zero-dep Node script; single polite fetches)`;
const MAX_FINDINGS_STORED_PER_CLASS = 50;
const MAX_EXAMPLES_IN_REPORT = 10;
const MAX_ENCLOSURE_CHECKS = 50;
const FUTURE_SKEW_MS = 60 * 60 * 1000; // 1h clock-skew tolerance for future dates

// Published scoring formula: start at 100, deduct per finding, capped per class.
const SCORING = {
  feed_fetch_error:        { per: 20, cap: 20, severity: "critical", label: "Feed could not be fetched" },
  feed_not_discoverable:   { per: 15, cap: 15, severity: "critical", label: "Homepage advertises no feed (no <link rel=\"alternate\">)" },
  malformed_xml:           { per: 20, cap: 20, severity: "critical", label: "Feed XML is not well-formed" },
  malformed_json:          { per: 20, cap: 20, severity: "critical", label: "Feed JSON does not parse" },
  unknown_format:          { per: 15, cap: 15, severity: "critical", label: "Feed format not recognized (not RSS 2.0 / Atom 1.0 / JSON Feed)" },
  empty_feed:              { per: 15, cap: 15, severity: "critical", label: "Feed contains zero items" },
  missing_channel_element: { per: 6,  cap: 18, severity: "critical", label: "Required feed-level element missing" },
  missing_item_element:    { per: 3,  cap: 15, severity: "critical", label: "Required item element missing" },
  duplicate_guid:          { per: 5,  cap: 20, severity: "critical", label: "Duplicate GUID/id (extra occurrences)" },
  encoding_mismatch:       { per: 10, cap: 10, severity: "critical", label: "Declared encoding does not match the actual bytes" },
  duplicate_link:          { per: 3,  cap: 12, severity: "warning",  label: "Duplicate item links (extra occurrences)" },
  missing_guid:            { per: 2,  cap: 10, severity: "warning",  label: "RSS item without a <guid>" },
  guid_not_permalink:      { per: 1,  cap: 4,  severity: "warning",  label: "GUID claims isPermaLink but is not a URL" },
  date_invalid:            { per: 3,  cap: 12, severity: "warning",  label: "Item date is not a valid date" },
  date_nonstandard:        { per: 2,  cap: 8,  severity: "warning",  label: "Item date parses but breaks the format's date grammar" },
  future_date:             { per: 4,  cap: 12, severity: "warning",  label: "Item dated in the future" },
  missing_date:            { per: 2,  cap: 8,  severity: "warning",  label: "RSS item without a <pubDate>" },
  missing_self_link:       { per: 4,  cap: 4,  severity: "warning",  label: "No self link (atom:link rel=\"self\" / feed_url)" },
  self_link_mismatch:      { per: 2,  cap: 2,  severity: "warning",  label: "Self link points at a different URL than the feed was fetched from" },
  discover_link_mismatch:  { per: 4,  cap: 4,  severity: "warning",  label: "Homepage advertises a feed, but not this feed URL" },
  stale_feed:              { per: 6,  cap: 6,  severity: "warning",  label: "Feed is stale (newest item older than the stale threshold)" },
  enclosure_incomplete:    { per: 2,  cap: 8,  severity: "warning",  label: "Enclosure missing url/type/length attributes" },
  enclosure_unreachable:   { per: 3,  cap: 9,  severity: "warning",  label: "Enclosure URL unreachable (HEAD check)" },
  wrong_content_type:      { per: 3,  cap: 3,  severity: "warning",  label: "Feed served with a non-feed Content-Type" },
  charset_conflict:        { per: 2,  cap: 2,  severity: "warning",  label: "HTTP charset conflicts with the XML encoding declaration" },
  html_unescaped_amp:      { per: 2,  cap: 6,  severity: "warning",  label: "Bare & in content:encoded HTML (must be &amp;)" },
  content_not_escaped:     { per: 3,  cap: 9,  severity: "warning",  label: "content:encoded carries raw HTML elements instead of escaped/CDATA HTML" },
  invalid_channel_link:    { per: 3,  cap: 3,  severity: "warning",  label: "Feed-level link is not an absolute URL" },
  item_link_invalid:       { per: 2,  cap: 8,  severity: "warning",  label: "Item link is not an absolute URL" },
  empty_item_content:      { per: 2,  cap: 8,  severity: "warning",  label: "Item has neither description nor full content" },
  no_full_content:         { per: 2,  cap: 2,  severity: "info",     label: "No item carries full content (excerpt-only feed)" },
  date_out_of_order:       { per: 1,  cap: 3,  severity: "info",     label: "Items not in newest-first order" },
};

const FIX_HINTS = {
  malformed_xml: "Fix the XML so it parses (match every opening tag, escape & as &amp;). Strict feed parsers discard malformed feeds wholesale — this is the #1 silent feed killer.",
  malformed_json: "Fix the JSON syntax. JSON Feed readers cannot recover from a parse error.",
  duplicate_guid: "Give every item a unique, stable GUID. Readers treat a repeated GUID as \"already seen\" and silently hide the newer post.",
  missing_guid: "Add a stable <guid> to every item (the permalink URL, or isPermaLink=\"false\" with a unique ID). Without one, readers fall back to the link and dedupe unpredictably.",
  guid_not_permalink: "Either make the GUID the item's permalink URL or set isPermaLink=\"false\". A non-URL GUID with isPermaLink left true misleads readers that link to it.",
  duplicate_link: "Two items share one link. If these are distinct posts, give each its own URL; if one is an update, merge them.",
  date_invalid: "Use a real date in the format's grammar (RSS: RFC-822 like \"Mon, 02 Dec 2026 06:45:00 GMT\"; Atom/JSON Feed: ISO-8601/RFC-3339). Unparseable dates make readers sort the item by fetch time or drop it.",
  date_nonstandard: "The date parses leniently but breaks the spec grammar, so strict parsers may reject it. Rewrite it in the format's canonical grammar.",
  future_date: "Publish dates must not be in the future (beyond clock skew). Future-dated items are hidden or pinned wrongly by many readers until the date passes.",
  missing_date: "Add <pubDate> to every RSS item. Dateless items sort by fetch time and can resurface as \"new\" on every reader sync.",
  missing_self_link: "Add <atom:link href=\"<this feed's URL>\" rel=\"self\" type=\"application/rss+xml\"/> to the channel (Atom: <link rel=\"self\">; JSON Feed: feed_url). Aggregators and feed proxies use it to canonicalize the feed.",
  self_link_mismatch: "Make the self link exactly the URL the feed is served from (after redirects). A stale self link splits subscribers across two feed identities.",
  feed_not_discoverable: "Add <link rel=\"alternate\" type=\"application/rss+xml\" title=\"...\" href=\"<feed URL>\"> to your homepage <head>. Without it, browsers and readers cannot auto-discover the feed.",
  discover_link_mismatch: "Point the homepage's <link rel=\"alternate\"> at this feed URL (or audit the URL it does advertise). Subscribers following the homepage link land on a different feed than the one you maintain.",
  stale_feed: "The newest item is older than the stale threshold. If the feed is intentionally dormant, this is informational; if you published recently, your generator is not updating the feed.",
  empty_feed: "Publish at least one item, or check why the generator emitted an empty feed.",
  missing_channel_element: "Add the missing feed-level element(s). RSS 2.0 requires channel title/link/description; Atom requires feed id/title/updated; JSON Feed requires version/title.",
  missing_item_element: "Add the missing element(s) to the item. RSS items need title and link; Atom entries need id/title/updated (plus an alternate link readers can open); JSON Feed items need id and content_html or content_text.",
  encoding_mismatch: "Make the encoding declaration tell the truth: serve UTF-8 bytes with encoding=\"UTF-8\" (and a matching HTTP charset). Mislabeled bytes render as mojibake in readers.",
  charset_conflict: "Align the HTTP Content-Type charset with the XML declaration — when they disagree, parsers guess, and some guess wrong.",
  enclosure_incomplete: "Give every enclosure url, type (MIME), and length (bytes). Podcast directories reject incomplete enclosures.",
  enclosure_unreachable: "Fix or remove the dead enclosure URL — podcast apps and readers fail the download silently.",
  wrong_content_type: "Serve the feed as application/rss+xml, application/atom+xml, application/feed+json, or application/xml — not text/html. Strict readers refuse HTML-typed feeds.",
  html_unescaped_amp: "Escape bare & as &amp; inside content:encoded HTML. Browsers tolerate it; strict HTML parsers in readers may not.",
  content_not_escaped: "Wrap content:encoded HTML in CDATA or entity-escape it. Raw HTML elements inside content:encoded break extractors that expect text.",
  invalid_channel_link: "Make the feed-level link the site's absolute homepage URL.",
  item_link_invalid: "Make every item link an absolute URL. Relative links break in readers that do not resolve them against the feed URL.",
  empty_item_content: "Give the item a description or full content — an item with only a title renders as an empty shell in readers.",
  no_full_content: "Excerpt-only is a legitimate choice, but full content (content:encoded) keeps readers inside reader apps instead of forcing a click-through. Informational only.",
  date_out_of_order: "Emit items newest-first. Most readers re-sort, but some display feed order as-is.",
  unknown_format: "Serve a recognized feed format: RSS 2.0 (<rss version=\"2.0\">), Atom 1.0 (<feed>), or JSON Feed (version https://jsonfeed.org/version/1.1).",
  feed_fetch_error: "The feed URL must return HTTP 200 with the feed body. Check the path, redirects, and bot rules — readers treat any error as \"no new posts\".",
};

// ---------- argument parsing ----------

function parseArgs(argv) {
  const opts = {
    target: null, json: undefined, now: null, discover: false, feedIndex: 0,
    homepage: null, checkEnclosures: false, staleDays: 90, timeout: 20000, help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--json") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) { opts.json = next; i++; } else opts.json = "-";
    } else if (a === "--now") opts.now = argv[++i];
    else if (a === "--discover") opts.discover = true;
    else if (a === "--feed-index") opts.feedIndex = Number(argv[++i]);
    else if (a === "--homepage") opts.homepage = argv[++i];
    else if (a === "--check-enclosures") opts.checkEnclosures = true;
    else if (a === "--stale-days") opts.staleDays = Number(argv[++i]);
    else if (a === "--timeout") opts.timeout = Number(argv[++i]);
    else if (a.startsWith("--")) throw new Error(`Unknown option: ${a}`);
    else if (!opts.target) opts.target = a;
    else throw new Error(`Unexpected extra argument: ${a}`);
  }
  if (opts.feedIndex !== undefined && (!Number.isInteger(opts.feedIndex) || opts.feedIndex < 0)) throw new Error(`--feed-index must be a non-negative integer`);
  if (!Number.isFinite(opts.staleDays) || opts.staleDays < 0) throw new Error(`--stale-days must be a non-negative number`);
  if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) throw new Error(`--timeout must be a positive number of milliseconds`);
  return opts;
}

function referenceInstant(nowArg) {
  if (nowArg) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nowArg)) throw new Error(`--now must be YYYY-MM-DD, got: ${nowArg}`);
    const d = new Date(`${nowArg}T23:59:59Z`);
    if (Number.isNaN(d.getTime())) throw new Error(`--now is not a valid date: ${nowArg}`);
    return { instant: d, label: nowArg };
  }
  const now = new Date();
  return { instant: now, label: now.toISOString().slice(0, 10) };
}

// ---------- fetching / reading ----------

async function fetchBytes(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml, application/json, text/html;q=0.5, */*;q=0.1" },
      redirect: "follow",
      signal: ctrl.signal,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      ok: res.status >= 200 && res.status < 300, status: res.status, finalUrl: res.url,
      contentType: res.headers.get("content-type"), bytes: buf.length, buffer: buf,
      error: null, fetch_ms: Date.now() - started,
    };
  } catch (e) {
    return { ok: false, status: null, finalUrl: url, contentType: null, bytes: 0, buffer: null, error: String(e && e.message ? e.message : e), fetch_ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

async function headCheck(url, timeoutMs) {
  const started = Date.now();
  const attempt = async (method) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { method, headers: { "User-Agent": UA }, redirect: "follow", signal: ctrl.signal });
      if (method === "GET" && res.body) { try { await res.body.cancel(); } catch { /* ignore */ } }
      return { status: res.status, finalUrl: res.url, error: null };
    } catch (e) {
      return { status: null, finalUrl: url, error: String(e && e.message ? e.message : e) };
    } finally {
      clearTimeout(timer);
    }
  };
  let r = await attempt("HEAD");
  if (r.status === 405 || r.status === 501) r = await attempt("GET"); // some servers refuse HEAD
  return { ...r, fetch_ms: Date.now() - started };
}

function readLocalBytes(path) {
  try {
    const buf = readFileSync(path);
    return { ok: true, status: null, finalUrl: path, contentType: null, bytes: buf.length, buffer: buf, error: null, fetch_ms: null };
  } catch (e) {
    return { ok: false, status: null, finalUrl: path, contentType: null, bytes: 0, buffer: null, error: String(e && e.message ? e.message : e), fetch_ms: null };
  }
}

// ---------- encoding handling ----------

function normalizeEncodingLabel(label) {
  if (!label) return null;
  const l = String(label).trim().toLowerCase().replace(/_/g, "-");
  if (l === "utf8") return "utf-8";
  if (l === "utf-16" || l === "utf16") return "utf-16le";
  return l;
}

function sniffEncoding(buffer, httpCharset) {
  let bom = null;
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) bom = "utf-8";
  else if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) bom = "utf-16le";
  else if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) bom = "utf-16be";
  const head = buffer.subarray(0, Math.min(buffer.length, 512)).toString("latin1");
  const declMatch = /<\?xml[^>]*encoding\s*=\s*["']([^"']+)["']/i.exec(head);
  const declared = normalizeEncodingLabel(declMatch ? declMatch[1] : null);
  return { bom, declared, httpCharset: normalizeEncodingLabel(httpCharset) };
}

function isStrictUtf8(buffer) {
  try { new TextDecoder("utf-8", { fatal: true }).decode(buffer); return true; } catch { return false; }
}

function hasUtf8Multibyte(buffer) {
  for (let i = 0; i < buffer.length - 1; i++) {
    if (buffer[i] >= 0xc2 && buffer[i] <= 0xdf && buffer[i + 1] >= 0x80 && buffer[i + 1] <= 0xbf) return true;
    if (buffer[i] >= 0xe0 && buffer[i] <= 0xef && buffer[i + 1] >= 0x80 && buffer[i + 1] <= 0xbf) return true;
  }
  return false;
}

function decodeFeedBytes(buffer, enc, isJson) {
  const problems = [];
  const effective = enc.declared || enc.bom || "utf-8";
  if (enc.bom && enc.declared && enc.bom !== enc.declared && !(enc.bom === "utf-16le" && enc.declared === "utf-16le")) {
    problems.push(`Byte-order mark says ${enc.bom} but the XML declaration says ${enc.declared}`);
  }
  if (enc.declared === "us-ascii") {
    if (buffer.some((b) => b >= 0x80)) problems.push("Declared us-ascii but the bytes contain non-ASCII values");
  } else if (enc.declared === "iso-8859-1" || enc.declared === "windows-1252" || enc.declared === "latin1") {
    if (isStrictUtf8(buffer) && hasUtf8Multibyte(buffer)) {
      problems.push(`Declared ${enc.declared} but the bytes are valid UTF-8 with multibyte sequences (mislabeled UTF-8)`);
    }
  } else if (effective === "utf-8") {
    if (!isStrictUtf8(buffer)) problems.push(isJson
      ? "JSON must be UTF-8, but the bytes are not valid UTF-8"
      : "Bytes are not valid UTF-8, but UTF-8 is the declared/default encoding");
  }
  let text;
  try {
    text = new TextDecoder(effective, { fatal: false }).decode(buffer);
  } catch {
    text = buffer.toString("utf8");
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const replacementChars = (text.match(/\uFFFD/g) || []).length;
  if (replacementChars > 0 && problems.length === 0) {
    problems.push(`Decoding produced ${replacementChars} U+FFFD replacement character(s) — bytes do not fit the declared encoding`);
  }
  return { text, effective, problems, replacementChars };
}

// ---------- lightweight XML well-formedness check ----------

function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === "\n") line++;
  return line;
}

function checkXml(text) {
  const errors = [];
  const stack = [];
  let root = null;
  let rootAttrs = "";
  let rootClosed = false;
  let i = 0;
  const n = text.length;
  const pushError = (message, at) => { if (errors.length < 20) errors.push({ message, line: lineAt(text, at) }); };

  while (i < n) {
    if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i);
      if (end === -1) { pushError("Unterminated processing instruction", i); break; }
      i = end + 2;
    } else if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i);
      if (end === -1) { pushError("Unterminated XML comment", i); break; }
      i = end + 3;
    } else if (text.startsWith("<![CDATA[", i)) {
      const end = text.indexOf("]]>", i);
      if (end === -1) { pushError("Unterminated CDATA section", i); break; }
      i = end + 3;
    } else if (text.startsWith("<!", i)) {
      let j = i + 2, depth = 0, closed = false;
      while (j < n) {
        if (text[j] === "[") depth++;
        else if (text[j] === "]") depth--;
        else if (text[j] === ">" && depth <= 0) { closed = true; break; }
        j++;
      }
      if (!closed) { pushError("Unterminated declaration", i); break; }
      i = j + 1;
    } else if (text.startsWith("</", i)) {
      const end = text.indexOf(">", i);
      if (end === -1) { pushError("Unterminated closing tag", i); break; }
      const name = text.slice(i + 2, end).trim();
      if (!/^[A-Za-z_][\w:.-]*$/.test(name)) {
        pushError(`Invalid closing tag name "</${name}>"`, i);
      } else if (stack.length === 0) {
        pushError(`Stray closing tag </${name}> with no matching opening tag`, i);
      } else if (stack[stack.length - 1] !== name) {
        pushError(`Mismatched closing tag </${name}> — expected </${stack[stack.length - 1]}>`, i);
        const idx = stack.lastIndexOf(name);
        if (idx !== -1) stack.length = idx;
        else stack.pop();
        if (stack.length === 0) rootClosed = true;
      } else {
        stack.pop();
        if (stack.length === 0) rootClosed = true;
      }
      i = end + 1;
    } else if (text[i] === "<") {
      let j = i + 1, quote = null, closed = false;
      while (j < n) {
        const c = text[j];
        if (quote) { if (c === quote) quote = null; }
        else if (c === '"' || c === "'") quote = c;
        else if (c === ">") { closed = true; break; }
        j++;
      }
      if (!closed) { pushError("Unterminated opening tag", i); break; }
      const inner = text.slice(i + 1, j).trim();
      const selfClosing = inner.endsWith("/");
      const name = inner.split(/\s+/)[0].replace(/\/$/, "");
      if (!/^[A-Za-z_][\w:.-]*$/.test(name)) {
        pushError(`Invalid tag name "<${name}>"`, i);
      } else {
        if (stack.length === 0) {
          if (rootClosed) pushError(`Multiple root elements (second root <${name}>)`, i);
          if (root === null) { root = name; rootAttrs = inner.slice(name.length); }
          if (selfClosing) rootClosed = true;
        }
        if (!selfClosing) stack.push(name);
      }
      i = j + 1;
    } else {
      const next = text.indexOf("<", i);
      const chunk = text.slice(i, next === -1 ? n : next);
      if (stack.length === 0 && chunk.trim() !== "") pushError("Text outside the root element", i);
      const amp = /&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.exec(chunk);
      if (amp) {
        const ent = /^&([A-Za-z][\w.-]*);?/.exec(chunk.slice(amp.index));
        pushError(ent && ent[1] && chunk[amp.index + ent[0].length - 1] === ";"
          ? `Undefined entity &${ent[1]}; — XML predefines only amp/lt/gt/quot/apos (escape & as &amp;)`
          : "Unescaped ampersand (& must be written as &amp;)", i + amp.index);
      }
      i = next === -1 ? n : next;
    }
  }
  if (stack.length > 0) pushError(`Unclosed element(s) at end of file: ${stack.map((s) => `<${s}>`).join(" > ")}`, n);
  if (root === null) pushError("No root element found", 0);
  return { well_formed: errors.length === 0, errors, root, rootAttrs };
}

// ---------- XML extraction helpers ----------

function decodeEntities(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
}

function parseAttrs(attrText) {
  const attrs = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrText || "")) !== null) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? "");
  return attrs;
}

// Raw inner XML of the first <tag>...</tag> (namespace-prefix aware by local name,
// or exact qualified name when the tag contains a colon).
function tagRaw(block, tag) {
  // The (?<!/) guard keeps self-closing tags (<atom:link .../>) from being
  // mistaken for the opening tag of a paired element.
  const pattern = tag.includes(":")
    ? `<${tag.replace(/:/g, "\\:")}(\\s[^>]*)?(?<!/)>([\\s\\S]*?)</${tag.replace(/:/g, "\\:")}>`
    : `<(?:[A-Za-z_][\\w.-]*:)?${tag}(\\s[^>]*)?(?<!/)>([\\s\\S]*?)</(?:[A-Za-z_][\\w.-]*:)?${tag}>`;
  const m = new RegExp(pattern, "i").exec(block);
  return m ? { raw: m[2], attrs: parseAttrs(m[1] || "") } : null;
}

function tagText(block, tag) {
  const r = tagRaw(block, tag);
  return r ? decodeEntities(r.raw).trim() : null;
}

function findBlocks(text, tag) {
  const re = new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${tag}(?:\\s[^>]*)?>[\\s\\S]*?</(?:[A-Za-z_][\\w.-]*:)?${tag}>`, "gi");
  return text.match(re) || [];
}

function findTags(block, tag) {
  // All opening/self-closing tags with this local name, as {attrs, rawTag}
  const out = [];
  const re = new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${tag}(\\s[^>]*?)?/?>`, "gi");
  let m;
  while ((m = re.exec(block)) !== null) out.push({ attrs: parseAttrs(m[1] || ""), rawTag: m[0] });
  return out;
}

function findQualifiedTags(block, qualified) {
  const out = [];
  const re = new RegExp(`<${qualified.replace(/:/g, "\\:")}(\\s[^>]*?)?/?>`, "gi");
  let m;
  while ((m = re.exec(block)) !== null) out.push({ attrs: parseAttrs(m[1] || ""), rawTag: m[0] });
  return out;
}

function isAbsoluteHttpUrl(s) {
  if (!s) return false;
  try {
    const u = new URL(s.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch { return false; }
}

// ---------- date parsing (RFC-822 + ISO-8601/RFC-3339, strict ranges) ----------

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const ZONE_OFFSETS_MIN = { ut: 0, utc: 0, gmt: 0, z: 0, est: -300, edt: -240, cst: -360, cdt: -300, mst: -420, mdt: -360, pst: -480, pdt: -420 };

function daysInMonth(y, mo) { return new Date(Date.UTC(y, mo + 1, 0)).getUTCDate(); }

function validYmdHms(y, mo, d, h, mi, s) {
  return mo >= 0 && mo <= 11 && d >= 1 && d <= daysInMonth(y, mo) && h >= 0 && h <= 23 && mi >= 0 && mi <= 59 && s >= 0 && s <= 60;
}

// Returns {date} on success, {rangeError:true} when the shape matches but a
// component is out of range, null when the shape does not match at all.
function parseRfc822(str) {
  const m = /^\s*(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s*,\s*)?(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s+([+-]\d{4}|[A-Za-z]{1,5})\s*$/i.exec(str);
  if (!m) return null;
  const d = Number(m[1]), mo = MONTHS[m[2].toLowerCase().slice(0, 3)];
  let y = Number(m[3]);
  if (y < 100) y += y <= 49 ? 2000 : 1900;
  const h = Number(m[4]), mi = Number(m[5]), s = Number(m[6] ?? 0);
  if (!validYmdHms(y, mo, d, h, mi, s)) return { rangeError: true };
  const zone = m[7];
  let offsetMin = 0;
  if (/^[+-]\d{4}$/.test(zone)) {
    const sign = zone[0] === "+" ? 1 : -1;
    offsetMin = sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3, 5)));
  } else {
    offsetMin = ZONE_OFFSETS_MIN[zone.toLowerCase()] ?? 0; // unknown alphabetic zones: treat as -0000 per RFC 2822
  }
  return { date: new Date(Date.UTC(y, mo, d, h, mi, s) - offsetMin * 60000) };
}

function parseIso8601(str) {
  const m = /^\s*(\d{4})-(\d{2})-(\d{2})(?:([Tt ])([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?\s*$/.exec(str);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
  const hasTime = m[4] !== undefined;
  const h = hasTime ? Number(m[5]) : 0, mi = hasTime ? Number(m[6]) : 0, s = hasTime ? Number(m[7] ?? 0) : 0;
  if (!validYmdHms(y, mo, d, h, mi, s)) return { rangeError: true };
  let offsetMin = 0;
  const tz = m[8];
  if (tz && tz !== "Z" && tz !== "z") {
    const sign = tz[0] === "+" ? 1 : -1;
    const digits = tz.slice(1).replace(":", "");
    offsetMin = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
  }
  const fullRfc3339 = hasTime && (m[4] === "T" || m[4] === "t") && tz !== undefined;
  return { date: new Date(Date.UTC(y, mo, d, h, mi, s) - offsetMin * 60000), fullRfc3339 };
}

// Classify a date string for a feed format: ok | nonstandard | invalid.
function classifyDate(str, format) {
  const s = String(str).trim();
  const rfc = parseRfc822(s);
  const iso = parseIso8601(s);
  if ((rfc && rfc.rangeError) || (iso && iso.rangeError)) return { status: "invalid", date: null };
  if (format === "rss") {
    if (rfc && rfc.date) return { status: "ok", date: rfc.date };
    if (iso && iso.date) return { status: "nonstandard", date: iso.date, note: "ISO-8601 date in an RSS pubDate (RFC-822 required)" };
  } else { // atom / jsonfeed expect RFC-3339
    if (iso && iso.date && iso.fullRfc3339) return { status: "ok", date: iso.date };
    if (iso && iso.date) return { status: "nonstandard", date: iso.date, note: "ISO-8601 date without full RFC-3339 time/offset" };
    if (rfc && rfc.date) return { status: "nonstandard", date: rfc.date, note: "RFC-822 date where RFC-3339 is required" };
  }
  const lenient = Date.parse(s);
  if (!Number.isNaN(lenient)) return { status: "nonstandard", date: new Date(lenient), note: "Parses leniently but matches neither RFC-822 nor ISO-8601 grammar" };
  return { status: "invalid", date: null };
}

// ---------- homepage feed discovery ----------

function discoverFeeds(html, baseUrl) {
  const out = [];
  const re = /<link\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const attrs = parseAttrs(m[0].replace(/^<link/i, "").replace(/\/?>$/, ""));
    const rel = (attrs.rel || "").toLowerCase();
    const type = (attrs.type || "").toLowerCase();
    if (!rel.split(/\s+/).includes("alternate")) continue;
    if (!["application/rss+xml", "application/atom+xml", "application/feed+json", "application/json"].includes(type)) continue;
    if (!attrs.href) continue;
    let resolved = attrs.href;
    try { resolved = new URL(attrs.href, baseUrl).href; } catch { /* keep raw */ }
    out.push({ href: resolved, declared_href: attrs.href, type, title: attrs.title || null });
  }
  return out;
}

function looksLikeHtml(text, contentType) {
  if (contentType && /text\/html/i.test(contentType)) return true;
  const head = text.slice(0, 2048).toLowerCase();
  return head.includes("<!doctype html") || head.includes("<html");
}

function feedUrlMatches(discoveredHref, feedUrl) {
  if (!discoveredHref || !feedUrl) return false;
  try {
    const a = new URL(discoveredHref);
    const b = new URL(feedUrl);
    if (a.href === b.href) return true;
    const norm = (u) => `${u.host}${u.pathname.replace(/\/$/, "")}`;
    return norm(a) === norm(b);
  } catch { return discoveredHref === feedUrl; }
}

// ---------- findings bookkeeping ----------

class Auditor {
  constructor() {
    this.counts = {};
    this.findings = [];
    this.storedPerClass = {};
    for (const k of Object.keys(SCORING)) { this.counts[k] = 0; this.storedPerClass[k] = 0; }
  }
  add(cls, subject, message) {
    this.counts[cls]++;
    if (this.storedPerClass[cls] < MAX_FINDINGS_STORED_PER_CLASS) {
      this.findings.push({ class: cls, severity: SCORING[cls].severity, subject: subject ?? null, message });
      this.storedPerClass[cls]++;
    }
  }
  score() {
    const deductions = [];
    let total = 0;
    for (const [cls, spec] of Object.entries(SCORING)) {
      const count = this.counts[cls];
      const deducted = Math.min(spec.cap, count * spec.per);
      if (count > 0) deductions.push({ class: cls, label: spec.label, count, per_unit: spec.per, cap: spec.cap, deducted });
      total += deducted;
    }
    return { value: Math.max(0, 100 - total), max: 100, total_deducted: total, deductions };
  }
  hasCritical() {
    return Object.entries(this.counts).some(([cls, c]) => c > 0 && SCORING[cls].severity === "critical");
  }
}

// ---------- format parsers (normalize to one item shape) ----------

function emptyItem(index) {
  return {
    index, title: null, link: null, guid: null, guid_is_permalink: null,
    date_raw: null, date_source: null, description_present: false,
    content_encoded_present: false, content_encoded_raw: null,
    enclosures: [],
  };
}

function parseRss(text, auditor) {
  const firstItemAt = text.search(/<(?:[A-Za-z_][\w.-]*:)?item(?:\s[^>]*)?>/i);
  const header = firstItemAt === -1 ? text : text.slice(0, firstItemAt);
  const channel = {
    title: tagText(header, "title"),
    link: tagText(header, "link"),
    description: tagText(header, "description"),
    language: tagText(header, "language"),
    last_build_date: tagText(header, "lastBuildDate"),
    self_link: null,
  };
  for (const t of [...findQualifiedTags(header, "atom:link"), ...findTags(header, "link")]) {
    if ((t.attrs.rel || "").toLowerCase() === "self" && t.attrs.href) { channel.self_link = t.attrs.href; break; }
  }
  if (!channel.title) auditor.add("missing_channel_element", "channel", "RSS channel has no <title>");
  if (!channel.link) auditor.add("missing_channel_element", "channel", "RSS channel has no <link>");
  else if (!isAbsoluteHttpUrl(channel.link)) auditor.add("invalid_channel_link", channel.link, `Channel <link> "${channel.link}" is not an absolute URL`);
  if (!channel.description) auditor.add("missing_channel_element", "channel", "RSS channel has no <description>");

  const items = [];
  const blocks = findBlocks(text, "item");
  blocks.forEach((b, idx) => {
    const it = emptyItem(idx);
    it.title = tagText(b, "title");
    it.link = tagText(b, "link");
    const guid = tagRaw(b, "guid");
    if (guid) {
      it.guid = decodeEntities(guid.raw).trim() || null;
      const p = (guid.attrs.ispermalink || "").toLowerCase();
      it.guid_is_permalink = p === "false" ? false : true; // RSS default is true
    }
    it.date_raw = tagText(b, "pubDate");
    it.date_source = it.date_raw ? "pubDate" : null;
    if (!it.date_raw) {
      it.date_raw = tagText(b, "dc:date");
      it.date_source = it.date_raw ? "dc:date" : null;
    }
    const desc = tagText(b, "description");
    it.description_present = Boolean(desc);
    const content = tagRaw(b, "content:encoded");
    if (content) {
      it.content_encoded_present = true;
      it.content_encoded_raw = content.raw;
    }
    for (const enc of findTags(b, "enclosure")) {
      it.enclosures.push({ url: enc.attrs.url || null, type: enc.attrs.type || null, length: enc.attrs.length || null });
    }
    if (!it.title) auditor.add("missing_item_element", `item ${idx + 1}`, "RSS item has no <title>");
    if (!it.link) auditor.add("missing_item_element", `item ${idx + 1}`, "RSS item has no <link>");
    items.push(it);
  });
  return { channel, items };
}

function atomLink(block, relWanted) {
  for (const t of findTags(block, "link")) {
    const rel = (t.attrs.rel || "alternate").toLowerCase();
    if (rel === relWanted && t.attrs.href) return t.attrs.href;
  }
  return null;
}

function parseAtom(text, auditor) {
  const firstEntryAt = text.search(/<(?:[A-Za-z_][\w.-]*:)?entry(?:\s[^>]*)?>/i);
  const header = firstEntryAt === -1 ? text : text.slice(0, firstEntryAt);
  const channel = {
    title: tagText(header, "title"),
    id: tagText(header, "id"),
    updated: tagText(header, "updated"),
    link: atomLink(header, "alternate"),
    self_link: atomLink(header, "self"),
    description: tagText(header, "subtitle"),
  };
  if (!channel.id) auditor.add("missing_channel_element", "feed", "Atom feed has no <id>");
  if (!channel.title) auditor.add("missing_channel_element", "feed", "Atom feed has no <title>");
  if (!channel.updated) auditor.add("missing_channel_element", "feed", "Atom feed has no <updated>");
  if (channel.link && !isAbsoluteHttpUrl(channel.link)) auditor.add("invalid_channel_link", channel.link, `Feed alternate link "${channel.link}" is not an absolute URL`);

  const items = [];
  const blocks = findBlocks(text, "entry");
  blocks.forEach((b, idx) => {
    const it = emptyItem(idx);
    it.title = tagText(b, "title");
    it.link = atomLink(b, "alternate");
    it.guid = tagText(b, "id");
    it.guid_is_permalink = false;
    it.date_raw = tagText(b, "updated");
    it.date_source = it.date_raw ? "updated" : null;
    it.published_raw = tagText(b, "published");
    it.description_present = Boolean(tagText(b, "summary"));
    const content = tagRaw(b, "content");
    if (content && decodeEntities(content.raw).trim()) {
      it.content_encoded_present = true;
      it.content_encoded_raw = content.raw;
    }
    for (const t of findTags(b, "link")) {
      if ((t.attrs.rel || "").toLowerCase() === "enclosure") {
        it.enclosures.push({ url: t.attrs.href || null, type: t.attrs.type || null, length: t.attrs.length || null });
      }
    }
    if (!it.guid) auditor.add("missing_item_element", `entry ${idx + 1}`, "Atom entry has no <id>");
    if (!it.title) auditor.add("missing_item_element", `entry ${idx + 1}`, "Atom entry has no <title>");
    if (!it.date_raw) auditor.add("missing_item_element", `entry ${idx + 1}`, "Atom entry has no <updated>");
    if (!it.link) auditor.add("missing_item_element", `entry ${idx + 1}`, "Atom entry has no alternate <link> readers can open");
    items.push(it);
  });
  return { channel, items };
}

function parseJsonFeed(text, auditor) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    auditor.add("malformed_json", "feed", `JSON does not parse: ${e.message}`);
    return { channel: {}, items: [], json_error: e.message };
  }
  const channel = {
    title: typeof doc.title === "string" ? doc.title : null,
    link: doc.home_page_url || null,
    description: doc.description || null,
    version: doc.version || null,
    self_link: doc.feed_url || null,
  };
  if (!channel.version || !/jsonfeed\.org\/version\/1/.test(String(channel.version))) {
    auditor.add("unknown_format", "feed", `JSON document has no JSON Feed version identifier (got "${channel.version ?? "none"}")`);
  }
  if (!channel.title) auditor.add("missing_channel_element", "feed", "JSON Feed has no title");
  if (channel.link && !isAbsoluteHttpUrl(channel.link)) auditor.add("invalid_channel_link", channel.link, `home_page_url "${channel.link}" is not an absolute URL`);
  if (!Array.isArray(doc.items)) {
    auditor.add("missing_channel_element", "feed", "JSON Feed has no items array");
    return { channel, items: [] };
  }
  const items = [];
  doc.items.forEach((raw, idx) => {
    const it = emptyItem(idx);
    it.title = typeof raw.title === "string" ? raw.title : null;
    it.link = raw.url || raw.external_url || null;
    it.guid = raw.id !== undefined && raw.id !== null ? String(raw.id) : null;
    it.guid_is_permalink = false;
    it.date_raw = raw.date_published || null;
    it.date_source = it.date_raw ? "date_published" : null;
    it.description_present = Boolean(raw.summary);
    if (typeof raw.content_html === "string" && raw.content_html.trim()) {
      it.content_encoded_present = true;
      it.content_encoded_raw = raw.content_html;
    } else if (typeof raw.content_text === "string" && raw.content_text.trim()) {
      it.description_present = true;
    }
    if (Array.isArray(raw.attachments)) {
      for (const a of raw.attachments) {
        it.enclosures.push({ url: a.url || null, type: a.mime_type || null, length: a.size_in_bytes !== undefined ? String(a.size_in_bytes) : null });
      }
    }
    if (!it.guid) auditor.add("missing_item_element", `item ${idx + 1}`, "JSON Feed item has no id");
    if (!it.content_encoded_present && !it.description_present) auditor.add("missing_item_element", `item ${idx + 1}`, "JSON Feed item has neither content_html nor content_text");
    items.push(it);
  });
  return { channel, items };
}

// ---------- shared item checks ----------

function bareAmpInHtml(html) {
  // A bare & is one that starts neither a character reference (&amp; &#38;)
  // nor a URL query parameter (&utm_source=...) inside an attribute.
  return /&(?!(?:[A-Za-z][\w.-]*;|#\d+;|#x[0-9a-fA-F]+;|[A-Za-z][\w.-]*=))/.exec(html);
}

function checkContentSanity(it, format, auditor) {
  if (!it.content_encoded_present || it.content_encoded_raw === null) return;
  const raw = it.content_encoded_raw;
  const subject = it.link || it.guid || `item ${it.index + 1}`;
  if (format === "jsonfeed") {
    // content_html is raw HTML by design; only the bare-& check applies.
    const amp = bareAmpInHtml(raw);
    if (amp) auditor.add("html_unescaped_amp", subject,
      `content_html contains a bare & near "${raw.slice(Math.max(0, amp.index - 20), amp.index + 20).replace(/\s+/g, " ")}"`);
    return;
  }
  const cdataMatch = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(raw);
  if (cdataMatch) {
    const html = cdataMatch[1];
    const amp = bareAmpInHtml(html);
    if (amp) {
      auditor.add("html_unescaped_amp", subject,
        `content:encoded HTML contains a bare & near "${html.slice(Math.max(0, amp.index - 20), amp.index + 20).replace(/\s+/g, " ")}"`);
    }
  } else if (format === "rss" && /<(p|div|a|span|br|img|ul|ol|li|h[1-6]|blockquote|strong|em)(\s[^>]*)?>/i.test(raw)) {
    auditor.add("content_not_escaped", subject,
      "content:encoded contains raw HTML elements (not CDATA-wrapped or entity-escaped)");
  }
}

async function runItemChecks(parsed, format, auditor, ctx) {
  const items = parsed.items;
  const notes = [];
  if (items.length === 0 && !parsed.json_error) {
    auditor.add("empty_feed", "feed", "Feed contains zero items");
  }

  // GUID / link duplication
  const guidCounts = new Map();
  const linkCounts = new Map();
  for (const it of items) {
    if (it.guid) guidCounts.set(it.guid, (guidCounts.get(it.guid) || 0) + 1);
    if (it.link) linkCounts.set(it.link, (linkCounts.get(it.link) || 0) + 1);
  }
  let duplicateGuidExtra = 0;
  for (const [guid, c] of guidCounts) {
    if (c > 1) {
      duplicateGuidExtra += c - 1;
      for (let k = 0; k < c - 1; k++) auditor.add("duplicate_guid", guid, `GUID/id "${guid}" is used by ${c} items (extra occurrence ${k + 1} of ${c - 1}) — readers will hide all but one`);
    }
  }
  let duplicateLinkExtra = 0;
  for (const [link, c] of linkCounts) {
    if (c > 1) {
      duplicateLinkExtra += c - 1;
      for (let k = 0; k < c - 1; k++) auditor.add("duplicate_link", link, `Item link "${link}" appears ${c} times (extra occurrence ${k + 1} of ${c - 1})`);
    }
  }

  // Dates
  const futureLimit = ctx.refInstant.getTime() + FUTURE_SKEW_MS;
  let newest = null, oldest = null;
  let prevDate = null;
  for (const it of items) {
    const subject = it.link || it.guid || `item ${it.index + 1}`;
    if (format === "rss" && !it.guid) auditor.add("missing_guid", subject, "RSS item has no <guid>");
    if (it.guid && it.guid_is_permalink && !isAbsoluteHttpUrl(it.guid)) {
      auditor.add("guid_not_permalink", it.guid, `GUID "${it.guid}" is not a URL but isPermaLink is not "false"`);
    }
    if (it.link && !isAbsoluteHttpUrl(it.link)) {
      auditor.add("item_link_invalid", it.link, `Item link "${it.link}" is not an absolute URL`);
    }
    if (!it.description_present && !it.content_encoded_present) {
      auditor.add("empty_item_content", subject, "Item has neither a description/summary nor full content");
    }
    checkContentSanity(it, format, auditor);

    it.date_parsed = null;
    it.date_status = null;
    if (!it.date_raw) {
      if (format === "rss") auditor.add("missing_date", subject, "RSS item has no <pubDate> (and no dc:date)");
    } else {
      const c = classifyDate(it.date_raw, format);
      it.date_status = c.status;
      if (c.status === "invalid") {
        auditor.add("date_invalid", subject, `${it.date_source} "${it.date_raw}" is not a valid date`);
      } else {
        it.date_parsed = c.date;
        if (c.status === "nonstandard") {
          auditor.add("date_nonstandard", subject, `${it.date_source} "${it.date_raw}" — ${c.note}`);
        }
        if (c.date.getTime() > futureLimit) {
          auditor.add("future_date", subject, `${it.date_source} ${it.date_raw} is after the reference instant ${ctx.refLabel} (+1h skew tolerance)`);
        } else {
          if (!newest || c.date > newest) newest = c.date;
          if (!oldest || c.date < oldest) oldest = c.date;
        }
        if (prevDate && c.date.getTime() > prevDate.getTime() + FUTURE_SKEW_MS) {
          auditor.add("date_out_of_order", subject, `Item dated ${it.date_raw} appears after an older item — feed is not newest-first`);
        }
        prevDate = c.date;
      }
    }
    // Atom published is optional, but must be valid when present
    if (it.published_raw) {
      const c = classifyDate(it.published_raw, format);
      if (c.status === "invalid") auditor.add("date_invalid", subject, `published "${it.published_raw}" is not a valid date`);
      else if (c.status === "nonstandard") auditor.add("date_nonstandard", subject, `published "${it.published_raw}" — ${c.note}`);
      else if (c.date.getTime() > futureLimit) auditor.add("future_date", subject, `published ${it.published_raw} is in the future`);
    }
  }

  // Feed-level dates (channel lastBuildDate / Atom feed updated)
  const feedDateRaw = parsed.channel.last_build_date || parsed.channel.updated || null;
  if (feedDateRaw) {
    const c = classifyDate(feedDateRaw, format);
    if (c.status === "invalid") auditor.add("date_invalid", "feed", `Feed-level date "${feedDateRaw}" is not a valid date`);
    else if (c.status === "nonstandard") auditor.add("date_nonstandard", "feed", `Feed-level date "${feedDateRaw}" — ${c.note}`);
    else if (c.date.getTime() > futureLimit) auditor.add("future_date", "feed", `Feed-level date ${feedDateRaw} is in the future`);
  }

  // Self link
  if (!parsed.channel.self_link) {
    auditor.add("missing_self_link", "feed", format === "jsonfeed"
      ? "JSON Feed has no feed_url self reference"
      : "Feed has no self link (atom:link rel=\"self\")");
  } else if (ctx.feedFinalUrl && !feedUrlMatches(parsed.channel.self_link, ctx.feedFinalUrl)) {
    auditor.add("self_link_mismatch", parsed.channel.self_link,
      `Self link "${parsed.channel.self_link}" differs from the URL the feed was fetched from ("${ctx.feedFinalUrl}")`);
  }

  // Full-content presence
  const withContent = items.filter((i) => i.content_encoded_present).length;
  if (items.length > 0 && withContent === 0) {
    auditor.add("no_full_content", "feed", `None of the ${items.length} items carries full content (${format === "rss" ? "content:encoded" : format === "atom" ? "content" : "content_html"}) — excerpt-only feed`);
  }

  // Staleness
  let newestAgeDays = null;
  if (newest) {
    newestAgeDays = Math.floor((ctx.refInstant.getTime() - newest.getTime()) / 86400000);
    if (newestAgeDays > ctx.staleDays) {
      auditor.add("stale_feed", "feed", `Newest item is dated ${newest.toISOString().slice(0, 10)} — ${newestAgeDays} days before the reference date ${ctx.refLabel} (stale threshold ${ctx.staleDays} days)`);
    }
  } else if (items.length > 0) {
    notes.push("Staleness not assessed: no item has a valid, non-future date");
  }

  // Enclosures
  const allEnclosures = [];
  for (const it of items) {
    for (const enc of it.enclosures) {
      const entry = { item_index: it.index, item_link: it.link, ...enc, checked: false, status: null, final_url: null, fetch_ms: null, error: null };
      const missing = [];
      if (!enc.url) missing.push("url");
      if (!enc.type) missing.push("type");
      if (!enc.length) missing.push("length");
      if (missing.length > 0) {
        auditor.add("enclosure_incomplete", enc.url || it.link || `item ${it.index + 1}`,
          `Enclosure is missing ${missing.join(", ")} attribute(s)`);
      } else if (!isAbsoluteHttpUrl(enc.url)) {
        auditor.add("enclosure_incomplete", enc.url, `Enclosure url "${enc.url}" is not an absolute URL`);
      }
      allEnclosures.push(entry);
    }
  }
  if (ctx.checkEnclosures) {
    let checked = 0;
    for (const entry of allEnclosures) {
      if (checked >= MAX_ENCLOSURE_CHECKS) { notes.push(`Enclosure HEAD checks capped at ${MAX_ENCLOSURE_CHECKS}; remaining enclosures not checked`); break; }
      if (!entry.url || !isAbsoluteHttpUrl(entry.url)) continue;
      checked++;
      const r = await headCheck(entry.url, ctx.timeout);
      entry.checked = true;
      entry.status = r.status;
      entry.final_url = r.finalUrl;
      entry.fetch_ms = r.fetch_ms;
      entry.error = r.error;
      const reachable = r.status !== null && r.status >= 200 && r.status < 400;
      if (!reachable) {
        auditor.add("enclosure_unreachable", entry.url,
          `Enclosure HEAD check failed (status ${r.status ?? "network error"}${r.error ? `: ${r.error}` : ""})`);
      }
    }
  }

  return {
    stats: {
      item_count: items.length,
      unique_guids: guidCounts.size,
      duplicate_guid_extra: duplicateGuidExtra,
      duplicate_link_extra: duplicateLinkExtra,
      items_with_content_encoded: withContent,
      newest_item_date: newest ? newest.toISOString() : null,
      oldest_item_date: oldest ? oldest.toISOString() : null,
      newest_item_age_days: newestAgeDays,
      enclosure_count: allEnclosures.length,
      enclosures_checked: allEnclosures.filter((e) => e.checked).length,
      enclosures_unreachable: allEnclosures.filter((e) => e.checked && !(e.status >= 200 && e.status < 400)).length,
      is_podcast: allEnclosures.some((e) => e.type && /^(audio|video)\//i.test(e.type)),
    },
    enclosures: allEnclosures,
    notes,
  };
}

// ---------- main ----------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.target) {
    console.log(`Feed Auditor v${VERSION}\n\nUsage: node scripts/audit.mjs <feed-url | homepage-url | local-file> [options]\n  --discover            Treat target as a homepage and audit its discovered feed\n  --feed-index <n>      Which discovered feed to audit (default 0)\n  --homepage <url>      Also verify this homepage advertises the audited feed\n  --check-enclosures    HEAD-check enclosure URLs\n  --json [path]         JSON evidence (to path, or stdout if no path)\n  --now YYYY-MM-DD      Reference date for future/stale checks (default today)\n  --stale-days <n>      Stale threshold in days (default 90)\n  --timeout <ms>        Per-fetch timeout (default 20000)\nExit: 0 clean, 1 critical findings, 2 usage error.`);
    process.exit(opts.help ? 0 : 2);
  }
  const { instant: refInstant, label: refLabel } = referenceInstant(opts.now);
  const auditor = new Auditor();
  const notes = [];

  const isUrl = /^https?:\/\//i.test(opts.target);
  let mode = isUrl ? "live" : "local";
  let feedFetch = null;        // {ok,status,finalUrl,contentType,bytes,buffer,error,fetch_ms}
  let feedSource = opts.target;
  let discovery = { checked: false, homepage_url: null, homepage_status: null, homepage_fetch_ms: null, discovered: [], matched: null, mode_used: null };

  const charsetOf = (ct) => {
    if (!ct) return null;
    const m = /charset\s*=\s*"?([^";\s]+)"?/i.exec(ct);
    return m ? m[1] : null;
  };

  // --- acquire the feed bytes (direct, discovered, or local) ---
  if (isUrl) {
    const first = await fetchBytes(opts.target, opts.timeout);
    const firstText = first.buffer ? first.buffer.toString("utf8") : "";
    const treatAsHomepage = opts.discover || (first.ok && looksLikeHtml(firstText, first.contentType));
    if (treatAsHomepage) {
      discovery.checked = true;
      discovery.mode_used = "discover";
      discovery.homepage_url = first.finalUrl;
      discovery.homepage_status = first.status;
      discovery.homepage_fetch_ms = first.fetch_ms;
      if (!first.ok) {
        auditor.add("feed_fetch_error", opts.target, `Homepage could not be fetched for discovery (status ${first.status ?? "network error"}${first.error ? `: ${first.error}` : ""})`);
        feedFetch = first;
      } else {
        discovery.discovered = discoverFeeds(firstText, first.finalUrl);
        if (discovery.discovered.length === 0) {
          auditor.add("feed_not_discoverable", first.finalUrl, "Homepage <head> contains no <link rel=\"alternate\" type=\"application/rss+xml|atom+xml\"> — readers and browsers cannot auto-discover a feed here");
          feedFetch = null;
        } else {
          const pick = discovery.discovered[Math.min(opts.feedIndex, discovery.discovered.length - 1)];
          if (opts.feedIndex >= discovery.discovered.length) notes.push(`--feed-index ${opts.feedIndex} out of range (${discovery.discovered.length} feed(s) discovered); audited index ${discovery.discovered.length - 1}`);
          discovery.matched = true;
          feedSource = pick.href;
          feedFetch = await fetchBytes(pick.href, opts.timeout);
          if (!feedFetch.ok) {
            auditor.add("feed_fetch_error", pick.href, `Discovered feed could not be fetched (status ${feedFetch.status ?? "network error"}${feedFetch.error ? `: ${feedFetch.error}` : ""})`);
          }
        }
      }
    } else {
      feedFetch = first;
      if (!first.ok) {
        auditor.add("feed_fetch_error", opts.target, `Feed could not be fetched (status ${first.status ?? "network error"}${first.error ? `: ${first.error}` : ""})`);
      }
    }
  } else {
    const p = resolve(opts.target);
    if (!existsSync(p) || !statSync(p).isFile()) { console.error(`Target file not found: ${opts.target}`); process.exit(2); }
    const local = readLocalBytes(p);
    const localText = local.buffer ? local.buffer.toString("utf8") : "";
    if (opts.discover || looksLikeHtml(localText, null)) {
      discovery.checked = true;
      discovery.mode_used = "discover-local";
      discovery.homepage_url = p;
      discovery.discovered = discoverFeeds(localText, "https://example.test/");
      // Re-resolve relative hrefs against the local directory
      discovery.discovered = discovery.discovered.map((d) => ({ ...d, href: /^https?:\/\//i.test(d.declared_href) ? d.declared_href : d.declared_href }));
      if (discovery.discovered.length === 0) {
        auditor.add("feed_not_discoverable", p, "Local HTML file contains no <link rel=\"alternate\"> feed link");
        feedFetch = null;
      } else {
        const pick = discovery.discovered[Math.min(opts.feedIndex, discovery.discovered.length - 1)];
        discovery.matched = true;
        feedSource = pick.href;
        if (/^https?:\/\//i.test(pick.href)) {
          feedFetch = await fetchBytes(pick.href, opts.timeout);
          if (!feedFetch.ok) auditor.add("feed_fetch_error", pick.href, `Discovered feed could not be fetched (status ${feedFetch.status ?? "network error"})`);
        } else {
          const sibling = join(dirname(p), pick.href.replace(/^\//, ""));
          feedFetch = readLocalBytes(sibling);
          feedSource = sibling;
          if (!feedFetch.ok) auditor.add("feed_fetch_error", sibling, `Discovered local feed file not readable (${feedFetch.error ?? "missing"})`);
        }
      }
    } else {
      feedFetch = local;
    }
  }

  // --- optional homepage discoverability check for direct mode ---
  if (opts.homepage && discovery.mode_used === null) {
    discovery.checked = true;
    discovery.mode_used = "homepage-check";
    discovery.homepage_url = opts.homepage;
    const hp = await fetchBytes(opts.homepage, opts.timeout);
    discovery.homepage_status = hp.status;
    discovery.homepage_fetch_ms = hp.fetch_ms;
    if (!hp.ok) {
      notes.push(`Homepage ${opts.homepage} could not be fetched (status ${hp.status ?? "network error"}); discoverability not assessed`);
      discovery.checked = false;
    } else {
      discovery.discovered = discoverFeeds(hp.buffer.toString("utf8"), hp.finalUrl);
      const feedUrlForMatch = feedFetch && feedFetch.finalUrl ? feedFetch.finalUrl : feedSource;
      if (discovery.discovered.length === 0) {
        auditor.add("feed_not_discoverable", hp.finalUrl, "Homepage <head> contains no <link rel=\"alternate\"> feed link — the feed exists but nothing points subscribers to it");
        discovery.matched = false;
      } else if (mode === "live") {
        discovery.matched = discovery.discovered.some((d) => feedUrlMatches(d.href, feedUrlForMatch));
        if (!discovery.matched) {
          auditor.add("discover_link_mismatch", hp.finalUrl,
            `Homepage advertises ${discovery.discovered.map((d) => d.href).join(", ")} but the audited feed is ${feedUrlForMatch}`);
        }
      } else {
        discovery.matched = true; // local file: presence of any advertised feed is the check
        notes.push("Local-file mode with --homepage: discoverability assessed as \"homepage advertises at least one feed\" (URL match not applicable)");
      }
    }
  }
  if (!discovery.checked) notes.push("Discoverability not checked — pass a homepage URL (discover mode) or --homepage <url> to verify the feed is advertised");

  // --- decode + format detection ---
  let format = "unknown";
  let formatDetail = {};
  let parsed = { channel: {}, items: [] };
  let xmlInfo = null;
  let encInfo = null;
  let itemStats = null;
  let enclosures = [];

  if (feedFetch && feedFetch.buffer) {
    const httpCharset = charsetOf(feedFetch.contentType);
    const enc = sniffEncoding(feedFetch.buffer, httpCharset);
    const trimmedHead = feedFetch.buffer.toString("utf8").trimStart();
    const looksJson = trimmedHead.startsWith("{");
    const decoded = decodeFeedBytes(feedFetch.buffer, enc, looksJson);
    encInfo = {
      declared: enc.declared, bom: enc.bom, http_charset: enc.httpCharset,
      effective: decoded.effective, replacement_chars: decoded.replacementChars,
      problems: decoded.problems,
    };
    for (const p of decoded.problems) auditor.add("encoding_mismatch", feedSource, p);
    if (enc.declared && enc.httpCharset && enc.declared !== enc.httpCharset) {
      auditor.add("charset_conflict", feedSource, `HTTP charset "${enc.httpCharset}" conflicts with the XML declaration "${enc.declared}"`);
    }
    if (feedFetch.contentType && /text\/html/i.test(feedFetch.contentType) && !looksJson) {
      auditor.add("wrong_content_type", feedSource, `Feed served as Content-Type "${feedFetch.contentType}"`);
    }

    if (looksJson) {
      format = "jsonfeed";
      parsed = parseJsonFeed(decoded.text, auditor);
      formatDetail = { version: parsed.channel.version || null };
      if (parsed.channel.version && /\/1\.1/.test(String(parsed.channel.version))) formatDetail.version_label = "JSON Feed 1.1";
      else if (parsed.channel.version) formatDetail.version_label = "JSON Feed 1.0";
    } else {
      xmlInfo = checkXml(decoded.text);
      if (!xmlInfo.well_formed) {
        auditor.add("malformed_xml", feedSource, `XML is not well-formed: ${xmlInfo.errors.map((e) => `${e.message} (line ${e.line})`).join("; ")}`);
      }
      const rootLocal = (xmlInfo.root || "").split(":").pop().toLowerCase();
      if (rootLocal === "rss") {
        format = "rss";
        const v = /version\s*=\s*"([^"]+)"/i.exec(xmlInfo.rootAttrs || "");
        formatDetail = { version: v ? v[1] : null, version_label: v && v[1] === "2.0" ? "RSS 2.0" : `RSS ${v ? v[1] : "(no version)"}` };
        if (!v || v[1] !== "2.0") notes.push(`RSS version attribute is "${v ? v[1] : "missing"}" — audited with RSS 2.0 rules`);
        parsed = parseRss(decoded.text, auditor);
      } else if (rootLocal === "feed") {
        format = "atom";
        formatDetail = { version_label: "Atom 1.0" };
        parsed = parseAtom(decoded.text, auditor);
      } else if (rootLocal === "rdf") {
        format = "rss";
        formatDetail = { version_label: "RSS 1.0 (RDF)" };
        notes.push("RSS 1.0/RDF feed — audited with RSS item rules; consider migrating to RSS 2.0 or Atom");
        parsed = parseRss(decoded.text, auditor);
      } else {
        auditor.add("unknown_format", feedSource, `Root element <${xmlInfo.root ?? "?"}> is not <rss>, <feed>, or <rdf:RDF>`);
      }
    }

    if (format !== "unknown") {
      const result = await runItemChecks(parsed, format, auditor, {
        refInstant, refLabel, staleDays: opts.staleDays,
        checkEnclosures: opts.checkEnclosures, timeout: opts.timeout,
        feedFinalUrl: mode === "live" && feedFetch ? feedFetch.finalUrl : null,
      });
      itemStats = result.stats;
      enclosures = result.enclosures;
      notes.push(...result.notes);
    }
  }

  const score = auditor.score();
  const criticalCount = Object.entries(auditor.counts).filter(([c, n]) => n > 0 && SCORING[c].severity === "critical").reduce((s, [, n]) => s + n, 0);
  const warningCount = Object.entries(auditor.counts).filter(([c, n]) => n > 0 && SCORING[c].severity === "warning").reduce((s, [, n]) => s + n, 0);
  const infoCount = Object.entries(auditor.counts).filter(([c, n]) => n > 0 && SCORING[c].severity === "info").reduce((s, [, n]) => s + n, 0);

  const summary = {
    score: score.value,
    critical_findings: criticalCount,
    warning_findings: warningCount,
    info_findings: infoCount,
    format,
    format_label: formatDetail.version_label || format,
    well_formed: xmlInfo ? xmlInfo.well_formed : null,
    xml_error_count: xmlInfo ? xmlInfo.errors.length : 0,
    item_count: itemStats ? itemStats.item_count : 0,
    unique_guids: itemStats ? itemStats.unique_guids : 0,
    duplicate_guid_extra: itemStats ? itemStats.duplicate_guid_extra : 0,
    duplicate_link_extra: itemStats ? itemStats.duplicate_link_extra : 0,
    missing_guid_count: auditor.counts.missing_guid,
    future_date_count: auditor.counts.future_date,
    invalid_date_count: auditor.counts.date_invalid,
    nonstandard_date_count: auditor.counts.date_nonstandard,
    missing_date_count: auditor.counts.missing_date,
    newest_item_date: itemStats ? itemStats.newest_item_date : null,
    oldest_item_date: itemStats ? itemStats.oldest_item_date : null,
    newest_item_age_days: itemStats ? itemStats.newest_item_age_days : null,
    stale: auditor.counts.stale_feed > 0,
    items_with_content_encoded: itemStats ? itemStats.items_with_content_encoded : 0,
    enclosure_count: itemStats ? itemStats.enclosure_count : 0,
    enclosures_checked: itemStats ? itemStats.enclosures_checked : 0,
    enclosures_unreachable: itemStats ? itemStats.enclosures_unreachable : 0,
    is_podcast: itemStats ? itemStats.is_podcast : false,
    self_link_present: Boolean(parsed.channel.self_link),
    discoverability_checked: discovery.checked,
    discoverable: discovery.checked ? discovery.discovered.length > 0 : null,
    discovered_feed_count: discovery.discovered.length,
    encoding_declared: encInfo ? encInfo.declared : null,
    encoding_problem_count: encInfo ? encInfo.problems.length : 0,
  };

  const evidence = {
    tool: "feed-auditor",
    version: VERSION,
    generated_at: new Date().toISOString(),
    target: { input: opts.target, mode, feed_source: feedSource },
    reference_date: refLabel,
    stale_days: opts.staleDays,
    check_enclosures: opts.checkEnclosures,
    fetch: feedFetch ? {
      status: feedFetch.status, final_url: feedFetch.finalUrl, content_type: feedFetch.contentType,
      bytes: feedFetch.bytes, fetch_error: feedFetch.error, fetch_ms: feedFetch.fetch_ms,
    } : null,
    discovery,
    encoding: encInfo,
    format: { detected: format, ...formatDetail },
    xml: xmlInfo ? { well_formed: xmlInfo.well_formed, root_element: xmlInfo.root, errors: xmlInfo.errors } : null,
    channel: parsed.channel,
    items: parsed.items.map((it) => ({
      index: it.index, title: it.title, link: it.link, guid: it.guid,
      guid_is_permalink: it.guid_is_permalink, date_raw: it.date_raw, date_source: it.date_source,
      date_parsed: it.date_parsed ? it.date_parsed.toISOString() : null, date_status: it.date_status ?? null,
      description_present: it.description_present, content_encoded_present: it.content_encoded_present,
      enclosure_count: it.enclosures.length,
    })),
    enclosures,
    findings: auditor.findings,
    counts_by_class: auditor.counts,
    score,
    summary,
    notes,
    exit_code: auditor.hasCritical() ? 1 : 0,
  };

  const report = renderReport(evidence);
  if (opts.json === "-") {
    console.log(JSON.stringify(evidence, null, 2));
  } else {
    console.log(report);
    if (opts.json) {
      writeFileSync(opts.json, JSON.stringify(evidence, null, 2) + "\n", "utf8");
      console.error(`JSON evidence written to ${opts.json}`);
    }
  }
  process.exit(evidence.exit_code);
}

function renderReport(ev) {
  const s = ev.summary;
  const L = [];
  L.push(`FEED AUDIT — ${ev.target.feed_source}`);
  L.push(`Mode: ${ev.target.mode}${ev.discovery.mode_used ? ` (${ev.discovery.mode_used})` : ""} | Reference date: ${ev.reference_date} | Auditor v${ev.version}`);
  L.push("");
  L.push(`SCORE: ${s.score}/100`);
  L.push(`Findings: ${s.critical_findings} critical, ${s.warning_findings} warning, ${s.info_findings} info`);
  L.push("");
  L.push("FEED");
  if (ev.fetch) {
    L.push(`  Fetched: ${ev.fetch.status ? `HTTP ${ev.fetch.status}` : "local file"}${ev.fetch.fetch_ms !== null && ev.fetch.fetch_ms !== undefined ? ` in ${ev.fetch.fetch_ms} ms` : ""}, ${ev.fetch.bytes} bytes${ev.fetch.content_type ? `, Content-Type ${ev.fetch.content_type}` : ""}`);
    if (ev.fetch.final_url && ev.fetch.final_url !== ev.target.feed_source && /^https?:\/\//i.test(ev.fetch.final_url)) L.push(`  Final URL: ${ev.fetch.final_url}`);
  } else {
    L.push("  Fetched: NO — no feed could be loaded (see findings)");
  }
  L.push(`  Format: ${s.format_label}${s.well_formed !== null ? ` | XML well-formed: ${s.well_formed ? "yes" : `NO (${s.xml_error_count} error(s))`}` : ""}`);
  if (ev.xml) for (const e of ev.xml.errors) L.push(`      XML error (line ${e.line}): ${e.message}`);
  L.push(`  Title: ${ev.channel.title ?? "(missing)"}`);
  L.push(`  Link: ${ev.channel.link ?? "(missing)"} | Self link: ${ev.channel.self_link ?? "(missing)"}`);
  if (ev.encoding) L.push(`  Encoding: declared ${ev.encoding.declared ?? "(none — UTF-8 default)"}${ev.encoding.bom ? `, BOM ${ev.encoding.bom}` : ""}${ev.encoding.http_charset ? `, HTTP charset ${ev.encoding.http_charset}` : ""} — ${s.encoding_problem_count === 0 ? "bytes match" : `${s.encoding_problem_count} problem(s)`}`);
  L.push("");
  L.push("ITEMS");
  L.push(`  Items: ${s.item_count} | Unique GUIDs: ${s.unique_guids} | Duplicate GUID extras: ${s.duplicate_guid_extra} | Duplicate link extras: ${s.duplicate_link_extra}`);
  L.push(`  Missing GUID: ${s.missing_guid_count} | With full content: ${s.items_with_content_encoded}/${s.item_count}`);
  L.push(`  Dates — future: ${s.future_date_count}, invalid: ${s.invalid_date_count}, nonstandard: ${s.nonstandard_date_count}, missing: ${s.missing_date_count}`);
  L.push(`  Newest item: ${s.newest_item_date ? s.newest_item_date.slice(0, 10) : "(none valid)"}${s.newest_item_age_days !== null ? ` (${s.newest_item_age_days} days old — ${s.stale ? "STALE" : "fresh"})` : ""} | Oldest: ${s.oldest_item_date ? s.oldest_item_date.slice(0, 10) : "—"}`);
  L.push(`  Enclosures: ${s.enclosure_count}${s.is_podcast ? " (podcast feed)" : ""}${ev.check_enclosures ? ` | HEAD-checked: ${s.enclosures_checked}, unreachable: ${s.enclosures_unreachable}` : " (HEAD checks off — pass --check-enclosures)"}`);
  L.push("");
  L.push("DISCOVERABILITY");
  if (!s.discoverability_checked) {
    L.push("  Not checked — pass a homepage URL or --homepage <url>");
  } else {
    L.push(`  Homepage: ${ev.discovery.homepage_url}${ev.discovery.homepage_status ? ` (HTTP ${ev.discovery.homepage_status})` : ""}`);
    L.push(`  Feeds advertised: ${s.discovered_feed_count}`);
    for (const d of ev.discovery.discovered) L.push(`    - ${d.href} (${d.type}${d.title ? `, "${d.title}"` : ""})`);
    L.push(`  Audited feed advertised: ${ev.discovery.matched === null ? "n/a" : ev.discovery.matched ? "yes" : "NO"}`);
  }
  L.push("");
  L.push("FINDINGS");
  const byClass = new Map();
  for (const f of ev.findings) {
    if (!byClass.has(f.class)) byClass.set(f.class, []);
    byClass.get(f.class).push(f);
  }
  const sevOrder = { critical: 0, warning: 1, info: 2 };
  const classes = [...byClass.keys()].sort((a, b) => sevOrder[SCORING[a].severity] - sevOrder[SCORING[b].severity]);
  if (classes.length === 0) L.push("  None. Clean audit.");
  for (const cls of classes) {
    const spec = SCORING[cls];
    const count = ev.counts_by_class[cls];
    L.push(`  [${spec.severity.toUpperCase()}] ${spec.label} — count ${count}`);
    const items = byClass.get(cls);
    for (const f of items.slice(0, MAX_EXAMPLES_IN_REPORT)) L.push(`      ${f.subject ? `${f.subject} — ` : ""}${f.message}`);
    if (count > Math.min(items.length, MAX_EXAMPLES_IN_REPORT)) L.push(`      … and ${count - Math.min(items.length, MAX_EXAMPLES_IN_REPORT)} more (full list in JSON evidence)`);
    if (FIX_HINTS[cls]) L.push(`      Fix: ${FIX_HINTS[cls]}`);
  }
  L.push("");
  L.push("SCORE BREAKDOWN (start 100, per-finding deductions capped per class)");
  if (ev.score.deductions.length === 0) L.push("  No deductions.");
  for (const d of ev.score.deductions) L.push(`  -${d.deducted}  ${d.label} (${d.count} × ${d.per_unit}, cap ${d.cap})`);
  L.push(`  Total deducted: ${ev.score.total_deducted} → Score ${s.score}/100`);
  if (ev.notes.length > 0) {
    L.push("");
    L.push("NOTES");
    for (const n of ev.notes) L.push(`  - ${n}`);
  }
  L.push("");
  L.push(ev.exit_code === 1
    ? "VERDICT: Critical findings present (exit 1). Fix the critical items first — they silently hide or drop posts in readers."
    : "VERDICT: No critical findings (exit 0). Address warnings to keep the feed robust across strict parsers.");
  return L.join("\n");
}

main().catch((e) => { console.error(`Error: ${e.message}`); process.exit(2); });
