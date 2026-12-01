# feed-auditor

![logo](logo.png)

## Install

```sh
gh skill install masboyalexandria/feed-auditor
npx skills add masboyalexandria/feed-auditor
```

Or copy `skills/feed-auditor/` into your agent's skills folder.

## Real proof (real subjects, measured)

Your feed broke and your readers never told you — they just stopped seeing new posts. Feed Auditor audits RSS 2.0, Atom 1.0, and JSON Feed 1.1 from the publisher's side: it discovers your feed from your homepage exactly like a reader would (or audits the feed URL directly, or a local file in CI), then checks the silent-failure classes — duplicate GUIDs that make readers hide new posts, invalid and future dates, missing self-links, encoding declarations that lie about the bytes, malformed XML with line numbers, stale items, incomplete or dead enclosures, and homepages that never advertise the feed at all. Scored /100 with a published 32-class deduction table, a human report with fix hints, JSON evidence, and a CI-friendly exit code (1 on critical findings).

Real runs shipped with the skill:

- **Planted broken fixture — 16/100.** 11 items with 20 planted checks, every one caught: duplicate GUID, duplicate link, future date (2099), invalid date (day 99, hour 25), nonstandard date format, missing self-link, unescaped `&` caught at line 56, an ISO-8859-1 declaration over UTF-8 bytes, a feed 913 days stale — 5 critical, 14 warning, 2 info findings. Clean Atom and JSON Feed fixtures both score 100/100.
- **masboyalexandria.hashnode.dev (live, discover mode) — 100/100.** The homepage advertises 1 feed, discovered at /rss.xml: well-formed RSS 2.0, self-link present, 3 items with 3/3 full content, fetched in 705 ms.
- **www.theverge.com (live, discover mode) — 99/100.** Healthy Atom comparator: 10 items, 10/10 full content, unique ids, valid dates; one −1 deduction for a single out-of-order entry.
- **BBC News (live) — 77/100.** The feed itself is well-formed with a correct self-link across 23 items — but bbc.com/news advertises zero feeds in its head (−15 critical: the feed exists, nothing points subscribers to it), 1 article link is duplicated, and 0/23 items carry full content.
- **Syntax podcast (live, discover + enclosure checks) — 85/100.** A 1,059-episode archive (10,045,579 bytes): all GUIDs unique, 50/50 HEAD-checked enclosures reachable — and episode 1058 ships with no `<link>` element at all, while 145 archive items share the bare homepage as their link.

Honest limits: best-effort extraction over a real well-formedness tokenizer (pathological CDATA nesting can mis-split an item), strict-but-not-exhaustive date grammars, enclosure HEAD checks opt-in and capped at 50, staleness as an adjustable threshold rather than a verdict, and discoverability read from served homepage HTML.

## Get it on Agensi

**→ [Mas Boy's creator profile on Agensi](https://www.agensi.io/r/MASBOY?to=/creators/masboyalexandria)** — this skill is free; the direct listing link replaces this line the moment it goes live.

## Pair it with

Pairs with **Sitemap & Robots Auditor** (the crawler-side twin: cross-checks your sitemap against your robots.txt and catches URLs submitted for indexing that crawlers are forbidden to fetch) and **SEO Fixer** (fix what readers and crawlers find when they arrive: titles, meta descriptions, heading outline, schema, alt text — generated from the page's real content). Run the trio in order: Feed Auditor (keep subscribers) → Sitemap & Robots Auditor (get indexed) → SEO Fixer (rank on Google).

---

Disclosure: links to Agensi on this page are affiliate links — if you sign up through them, Mas Boy may earn a commission at no extra cost to you.
