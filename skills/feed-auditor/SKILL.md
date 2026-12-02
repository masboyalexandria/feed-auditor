---
name: feed-auditor
description: "Audit an RSS 2.0, Atom 1.0, or JSON Feed 1.1 feed from the publisher's side — fetch it live (or discover it from a homepage) and catch the silent failures that make readers drop posts: duplicate GUIDs, invalid or future dates, missing self-links, encoding lies, stale items, dead enclosures, and feeds no homepage advertises, scored /100 with JSON evidence. Use when someone asks why subscribers stopped seeing new posts, wants an RSS/Atom feed check, or is debugging a podcast or blog feed."
---

# Feed Auditor

Your feed broke and your readers never told you — they just stopped seeing new posts. That is how feeds fail: silently. A duplicate GUID makes every reader hide the newer post as "already seen". One unescaped `&` makes strict parsers discard the whole file. A homepage that forgets its `<link rel="alternate">` makes the feed undiscoverable to every new subscriber. Nothing errors, nothing alerts — the audience just quietly stops growing. This skill audits the feed from the *publisher's* side: it fetches the real feed (or discovers it from your homepage exactly like a reader would), checks it against its own format's rules, and scores what it finds /100 with a published formula and a JSON evidence file you can diff after fixing.

The audit is done deterministically by `scripts/audit.mjs` (zero dependencies, Node 18+). Your job as the agent is the judgment around it: get the right target, run the script, explain the findings in subscriber terms, and give the user the fix order — never audit from memory of what a feed "probably" contains.

## Method

### 1. Intake — one input, three modes

- **Discover mode (start here when the user gives a site)**: pass the homepage URL, e.g. `https://example.com`. The script fetches the homepage, finds every `<link rel="alternate" type="application/rss+xml|atom+xml">` (JSON Feed's `application/feed+json` too), and audits the discovered feed — the same path a browser or reader takes. `--feed-index <n>` picks a different discovered feed when a homepage advertises several. Passing a homepage URL without `--discover` also works: HTML responses auto-enter discover mode.
- **Direct mode**: pass the feed URL itself. Add `--homepage <url>` to also verify the homepage advertises *this* feed — the check that catches "feed works, but nothing points subscribers to it".
- **Local mode**: pass a feed file (pre-deploy checks, staging exports, CI fixtures). A local HTML file enters discover mode against its sibling files.
- **Reference date**: future/stale checks compare against today. Pin `--now YYYY-MM-DD` when the user needs reproducible results (fixtures, CI, before/after comparisons). `--stale-days <n>` moves the staleness threshold (default 90).

If a live fetch fails (network error, bot wall), relay that honestly and ask for the feed file locally instead; a failed fetch is reported as a finding, never silently treated as "probably fine".

### 2. Run the audit

```sh
node scripts/audit.mjs https://example.com --discover --json evidence.json
node scripts/audit.mjs https://example.com/feed.xml --homepage https://example.com --json evidence.json
node scripts/audit.mjs ./feed.xml --now 2026-12-02 --json evidence.json
node scripts/audit.mjs https://example.com/podcast.xml --check-enclosures --json evidence.json
```

Exit code **1** means critical findings exist (CI-friendly), **0** means none, **2** means usage error. The human report prints to stdout; `--json <path>` writes the full evidence (every item, every finding, fetch timings, score breakdown).

### 3. What it checks

**Format & well-formedness**: RSS 2.0, Atom 1.0, and JSON Feed 1.1 detection (RSS 1.0/RDF is recognized and audited with RSS rules); XML well-formedness via a built-in lightweight parser (mismatched/unclosed tags, unescaped `&`, undefined entities — with line numbers); JSON parse errors; encoding declaration vs actual bytes (BOM, strict UTF-8 validation, mislabeled single-byte declarations, HTTP charset conflicts); feed served with a non-feed Content-Type.

**Required elements**: RSS channel title/link/description and item title/link; Atom feed id/title/updated and entry id/title/updated plus an alternate link; JSON Feed version/title and item id plus content. Empty elements count as missing.

**Identity**: GUID/id uniqueness (duplicates are critical — readers hide all but one), RSS items without a `<guid>`, GUIDs that claim `isPermaLink` but are not URLs, duplicate item links.

**Dates**: RFC-822 parsing for RSS, ISO-8601/RFC-3339 for Atom and JSON Feed, with strict component ranges (day 99 and Feb 30 are invalid, not "close enough"); dates that parse leniently but break the format's grammar are flagged separately; future dates (1-hour clock-skew tolerance); missing RSS pubDates; newest-first ordering; feed staleness from the newest item's age.

**Content & enclosures**: `content:encoded` presence per item and feed-wide; HTML sanity inside it (bare `&` in CDATA HTML, raw HTML elements where escaped/CDATA text belongs); enclosure presence with url/type/length completeness, and with `--check-enclosures` a HEAD request per enclosure (capped at 50, GET fallback for HEAD-refusing servers) recording the live status.

**Discoverability & self-reference**: homepage `<link rel="alternate">` discovery, homepage-advertises-a-different-feed mismatch, `atom:link rel="self"` presence on RSS (feed `<link rel="self">` on Atom, `feed_url` on JSON Feed), and self-link vs fetched-URL mismatch after redirects. Item counts, newest/oldest dates, and podcast detection (audio/video enclosures) are reported as summary facts.

### 4. Scoring formula (published, no black box)

Start at 100. Each finding deducts per occurrence, capped per class so no single defect type can dominate:

| Finding class | Severity | Per finding | Cap |
|---|---|---|---|
| Feed could not be fetched | critical | −20 | −20 |
| Feed XML not well-formed | critical | −20 | −20 |
| Feed JSON does not parse | critical | −20 | −20 |
| Homepage advertises no feed | critical | −15 | −15 |
| Feed format not recognized | critical | −15 | −15 |
| Feed contains zero items | critical | −15 | −15 |
| Declared encoding vs actual bytes mismatch | critical | −10 | −10 |
| Required feed-level element missing | critical | −6 | −18 |
| Duplicate GUID/id (extra occurrences) | critical | −5 | −20 |
| Required item element missing | critical | −3 | −15 |
| Feed is stale (newest item past threshold) | warning | −6 | −6 |
| Future-dated item | warning | −4 | −12 |
| No self link | warning | −4 | −4 |
| Homepage advertises a different feed URL | warning | −4 | −4 |
| Duplicate item links (extra occurrences) | warning | −3 | −12 |
| Invalid item date | warning | −3 | −12 |
| Enclosure URL unreachable (HEAD check) | warning | −3 | −9 |
| Raw HTML elements in content:encoded | warning | −3 | −9 |
| Feed served with non-feed Content-Type | warning | −3 | −3 |
| Feed-level link not an absolute URL | warning | −3 | −3 |
| Item without GUID (RSS) | warning | −2 | −10 |
| Nonstandard date format | warning | −2 | −8 |
| Item without pubDate (RSS) | warning | −2 | −8 |
| Enclosure missing attributes | warning | −2 | −8 |
| Bare & in content:encoded HTML | warning | −2 | −6 |
| Item link not an absolute URL | warning | −2 | −8 |
| Item with no description or content | warning | −2 | −8 |
| Self link points at a different URL | warning | −2 | −2 |
| HTTP charset vs XML declaration conflict | warning | −2 | −2 |
| GUID claims isPermaLink but is not a URL | warning | −1 | −4 |
| No item carries full content (excerpt-only) | info | −2 | −2 |
| Items not in newest-first order | info | −1 | −3 |

Classes stack (a feed that is malformed *and* undiscoverable carries both defects). Score floors at 0. Fetch latency is recorded in the evidence (`fetch_ms`) but not scored.

### 5. Present findings in fix order

Lead with the score and the criticals, each with its subscriber consequence in one line:

1. **Malformed XML / unparseable JSON / unfetchable feed** — strict readers discard or never see the whole feed. One broken tag can silently lose every post.
2. **Duplicate GUIDs** — readers treat the repeated GUID as already-seen and hide the newer post. This is the classic "my new post never showed up in Feedly" bug.
3. **Undiscoverable feed** — the feed may be perfect, but with no `<link rel="alternate">` on the homepage, no new subscriber can find it.
4. **Missing required elements / encoding mismatch** — items render as empty shells, or text arrives as mojibake.
5. **Warnings** (future dates, missing self-link, duplicate links, stale feed, dead enclosures) — future dates are the worst of these because readers hide the item until the date passes; a stale feed means your generator stopped updating even though you kept publishing.

Give the user the JSON evidence file alongside the report, and tell them to re-run after fixing: the before/after score delta, with identical reference dates, is the proof the fixes landed.

### 6. Honest limits — say these out loud

- **Extraction is best-effort, not a full XML parser.** The well-formedness checker is a real tokenizer (tags, CDATA, comments, entities, line numbers), but item extraction is pattern-based. On a malformed feed it recovers what it can — which is the point — but pathological nesting (a literal `</item>` inside CDATA text) can mis-split an item. Namespace handling is by local name with qualified-name support for `content:encoded`, `atom:link`, and `dc:date`.
- **Date grammars are strict but not exhaustive.** RFC-822 obsolete zone names and 2-digit years are handled; exotic RFC-5322 comments in dates are not. A date that only a lenient parser accepts is reported as nonstandard rather than silently trusted.
- **Enclosure HEAD checks are opt-in and capped** (50 per run). Some CDNs answer HEAD differently from GET; the auditor falls back to GET on 405/501, but a 403 bot wall can still read as "unreachable" — re-check flagged enclosures in a browser before deleting them.
- **Staleness is a threshold, not a verdict.** A deliberately dormant feed (seasonal podcast, archived blog) will flag stale; the finding exists so the publisher confirms the dormancy is intentional. `--stale-days` adjusts the threshold.
- **Discoverability reads the homepage HTML as served.** Feeds injected only by client-side JavaScript after load are invisible to it — and to most readers' discovery too, which is itself worth knowing.
- **Live results are a point in time.** Feeds rotate items hourly; re-run before treating a count as permanent.

## Proof runs (real subjects, numbers from the shipped evidence JSON)

All seven runs ship in `demo-evidence/`; re-running the documented commands reproduces them (live feeds may have changed since).

**Planted broken fixture** (`examples/broken-feed.xml`, defects listed in `examples/EXPECTED.md`) — score **16/100**, exit 1: 11 items carrying 20 planted checks, every one caught — unescaped `&` at line 56, ISO-8859-1 declaration over UTF-8 bytes, missing channel description, duplicate GUID, duplicate link, missing GUID, non-URL permalink GUID, invalid date (`99 May … 25:61`), nonstandard date (`05/30/2024`), future date (2099), missing pubDate, missing self-link, stale feed (newest item 2024-06-02, 913 days old at the pinned reference date), incomplete enclosure, bare `&` in CDATA HTML, raw HTML in `content:encoded`, relative item link, empty item, out-of-order items — 5 critical, 14 warning, 2 info findings. The malformed XML does not stop the audit: extraction recovers all 11 items and every other defect is still reported.

**Clean fixtures** — `examples/clean-atom.xml` (Atom 1.0) and `examples/clean-jsonfeed.json` (JSON Feed 1.1) both score **100/100**, exit 0, proving the non-RSS format paths end to end.

**Live: masboyalexandria.hashnode.dev** (the author's own blog, discover mode) — score **100/100**, exit 0: the homepage advertises exactly 1 feed, discovered as `https://masboyalexandria.hashnode.dev/rss.xml`; RSS 2.0, well-formed, self-link present, 3 items all carrying full content, all dates valid and current, fetched in 705 ms.

**Live: www.theverge.com** (discover mode, healthy comparator) — score **99/100**, exit 0: Atom 1.0 at `/rss/index.xml`, 10 items, 10/10 with full content, unique ids, valid RFC-3339 dates; the single deduction is 1 out-of-order entry (−1) where an updated story sits below older ones.

**Live: BBC News feed + homepage check** — score **77/100**, exit 1: the feed itself is well-formed RSS 2.0 with a correct self-link and 23 items, but `https://www.bbc.com/news` advertises **zero** feeds in its `<head>` (−15 critical — the feed exists, nothing points subscribers to it), 1 article link is duplicated, 0/23 items carry full content, and 8 entries sit out of newest-first order (capped −3). A giant publisher with a working feed that its own homepage never mentions.

**Live: Syntax podcast** (discover mode + `--check-enclosures`) — score **85/100**, exit 1: a 10,045,579-byte RSS archive of **1,059 episodes** fetched in 3,149 ms; all 1,059 GUIDs unique, all dates valid, **50 of 50 HEAD-checked enclosures reachable** — and two real defects: episode 1058 ships with **no `<link>` element at all** (critical), and 145 archive items share the bare homepage as their item link (152 duplicate-link extras, capped −12).

## Review ask

If this caught a real silent failure on your feed — a duplicate GUID hiding new posts, a homepage that never advertised the feed, a malformed tag discarding everything — a review helps other publishers find it. And if it scored your feed 100/100, that clean bill is worth a mention too.

## Pairs well with

This auditor checks that subscribers can *find and trust* your feed. **Sitemap & Robots Auditor** does the same job for crawlers — it cross-checks your sitemap against your robots.txt and catches URLs you submit for indexing that crawlers are forbidden to fetch. **SEO Fixer** fixes what readers and crawlers find when they arrive — titles, meta descriptions, heading outline, schema, and alt text, generated from the page's real content. Run the three together: Feed Auditor (keep subscribers) → Sitemap & Robots Auditor (get indexed) → SEO Fixer (rank on Google).
