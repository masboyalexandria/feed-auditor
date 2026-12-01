# Fixtures — planted defects (the auditor must catch every one)

Run the broken-feed audit with a pinned reference date so the date counts are
deterministic on any day:

```sh
node scripts/audit.mjs examples/broken-feed.xml --now 2026-12-02 --json demo-evidence/fixture.json
```

## `broken-feed.xml` — expected results

RSS 2.0 feed, 11 items. Every defect below is planted on purpose.

| # | Planted defect | Where | Expected count |
|---|---|---|---|
| 1 | Unescaped `&` in a title (XML not well-formed) | `Fish & Chips` title | malformed_xml = 1, error at line 56 |
| 2 | Encoding declaration lies (ISO-8859-1 declared, UTF-8 bytes) | `Café notes` title (UTF-8 `é`) | encoding_mismatch = 1 |
| 3 | Channel `<description>` missing | channel header | missing_channel_element = 1 |
| 4 | Item `<link>` missing | item 7 "Linkless post" | missing_item_element = 1 |
| 5 | Duplicate GUID | items 1+2 share `https://example.test/posts/alpha` | duplicate_guid_extra = 1 |
| 6 | Duplicate item link | items 1+3 share the alpha link | duplicate_link_extra = 1 |
| 7 | Item without `<guid>` | item 6 "Guideless post" | missing_guid = 1 |
| 8 | Non-URL GUID with isPermaLink left true | item 3 GUID `post-003` | guid_not_permalink = 1 |
| 9 | Invalid date (impossible components) | item 5 `Wed, 99 May 2024 25:61:00 GMT` | date_invalid = 1 |
| 10 | Nonstandard date format | item 4 `05/30/2024` (not RFC-822) | date_nonstandard = 1 |
| 11 | Future date | item 10 `Thu, 01 Jan 2099` | future_date = 1 |
| 12 | Missing `<pubDate>` | item 11 "Dateless post" | missing_date = 1 |
| 13 | No `atom:link rel="self"` | channel header | missing_self_link = 1 |
| 14 | Stale feed (newest valid item 2024-06-02) | whole feed vs `--now 2026-12-02` | stale_feed = 1, newest_item_age_days = 913 |
| 15 | Incomplete enclosure (no type/length) | item 9 `ep9.mp3` | enclosure_incomplete = 1 |
| 16 | Bare `&` in CDATA HTML content | item 8 `Tom & Jerry` | html_unescaped_amp = 1 |
| 17 | Raw HTML elements in `content:encoded` | item 9 `<p>Raw <strong>HTML</strong></p>` | content_not_escaped = 1 |
| 18 | Relative item link | item 10 `/posts/future` | item_link_invalid = 1 |
| 19 | Item with no description or content | item 10 | empty_item_content = 1 |
| 20 | Items out of newest-first order | item 6 (newer than item 4) + item 10 (2099) | date_out_of_order = 2 |

Totals: 11 items, 9 unique GUIDs, 3 items with full content, 1 enclosure,
5 critical / 14 warning / 2 info findings.

Expected score: **16/100**, exit code 1 (critical findings present).
Deductions: malformed 20, encoding 10, missing channel element 6, duplicate
GUID 5, missing item element 3, duplicate link 3, missing GUID 2,
GUID-not-permalink 1, invalid date 3, nonstandard date 2, future date 4,
missing date 2, missing self link 4, stale 6, enclosure incomplete 2,
bare-& 2, raw-HTML content 3, relative link 2, empty content 2,
out-of-order 2×1=2 → 84 deducted.

Note: the malformed XML (defect 1) does not stop the audit — extraction is
best-effort, so every other planted defect is still caught, exactly how the
auditor behaves on a real broken feed.

## Clean fixtures — expected results

```sh
node scripts/audit.mjs examples/clean-atom.xml --now 2026-12-02 --json demo-evidence/clean-atom.json
node scripts/audit.mjs examples/clean-jsonfeed.json --now 2026-12-02 --json demo-evidence/clean-jsonfeed.json
```

- `clean-atom.xml` — minimal Atom 1.0 feed (2 entries, self link, RFC-3339
  dates, escaped HTML content): expected score **100/100**, exit 0.
- `clean-jsonfeed.json` — minimal JSON Feed 1.1 document (2 items, feed_url,
  ISO-8601 dates): expected score **100/100**, exit 0.

Together with the RSS 2.0 broken fixture, the three fixtures prove all three
format paths: RSS 2.0, Atom 1.0, and JSON Feed 1.1.
