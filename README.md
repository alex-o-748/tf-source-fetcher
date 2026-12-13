# source-fetcher

A small Node HTTP service, deployed on Wikimedia Toolforge, that retrieves the
web page (or PDF) a Wikipedia citation points to, extracts readable text from
it, and returns that text to a caller. It exists so that the
`citation-checker-script` Wikipedia userscript can fetch arbitrary
third-party URLs without hitting CORS, and so a batch job can do the same
server-to-server.

This replaces the URL-fetching part of the [`public-ai-proxy`](https://github.com/alex-o-748/public-ai-proxy)
Cloudflare Worker. The Worker's *other* job — proxying LLM calls — is handled
separately by `llm-router`. This service does fetching and extraction only;
it does not proxy chat completions and does not implement `/log` (see
[Out of scope](#out-of-scope) below).

## ✅ Deployment status: live

Unattended fetching of third-party publisher URLs from Wikimedia
infrastructure has been cleared with WMCS (Wikimedia Cloud Services), and
the Internet Archive has confirmed the request volume this service expects
(up to ~100,000 requests) is fine on their end — they didn't specify a
rate beyond "watch for `429`s," which this service already does per-host
(see [Politeness](#politeness)). This service is ready for production
traffic.

## API contract

```
GET /?fetch=<url-encoded target URL>&page=<optional 1-based page number>
```

`page` only applies to paginated PDFs; most callers won't send it.

There is also `GET /metrics`, which returns process counters and memory as
JSON, plus `"cache"`: `ready`, `unavailable` (Redis not reachable — every
response will say `cached: false`) or `disabled`. It is temporary diagnostic scaffolding, not part of the contract — see
[the instrumentation](#the-instrumentation-temporary). It reports counts and
memory only: no URLs, no fetched content, nothing a caller supplied.

### Response — success

```json
{
  "content": "<extracted plain text>",
  "error": null,
  "status": 200,
  "pdf": false,
  "totalPages": null,
  "page": null,
  "truncated": false,
  "fetched_at": "2026-08-11T06:00:00.000Z",
  "cached": false
}
```

- **`status`** is the *upstream* site's HTTP status, not this service's own
  response status (see "Distinguishing refused from dead" below) — this is
  the single most important field.
- **`content`** is only ever present when the extracted *body* is at least 101
  characters; shorter content is reported as the "no usable content" error
  below instead. When the page carries publication metadata the body is
  preceded by a short header (see [Extraction](#extraction)); that header
  does not count toward the 101-character floor.
- **`truncated`** is `true` whenever we did not return the whole source. Two
  causes: the extracted text was cut at 100,000 characters (matching the
  reference Worker's tuning), or the page itself was too large to extract from
  in full and was cut at `MAX_PARSE_BYTES` before extraction (see
  [Memory](#memory-what-killed-this-service-and-what-bounds-it-now)). Either
  way the meaning for a caller is the same — evidence may lie past the cut —
  which is why they share a flag. The client additionally treats any response
  with `content.length >= 12000` as truncated on its own, regardless of this
  flag.
- **`pdf` / `totalPages` / `page`** — set for PDFs; `page` is only non-null
  when the caller passed a `page` param and it was honored.
- **`fetched_at`** — ISO timestamp of the actual upstream fetch. Used by the
  batch job to compute when a stored finding should be re-crawled. `null`
  when no upstream fetch actually happened (robots.txt block, our own rate
  limiting, or the host being unreachable).
- **`cached`** — whether this response was served from the Redis cache
  instead of freshly fetched.

### Response — no usable content

```json
{ "content": null, "error": "Source content was empty or too short to verify", "status": 200 }
```

The fetch succeeded but there was nothing worth sending — an empty page, a
JS-only shell, or extracted text under 101 characters.

### Response — failure

```json
{ "content": null, "error": "<short human-readable reason>", "status": 403 }
```

### Distinguishing "refused" from "dead"

This is the behavior most worth getting right, because callers (the
userscript today; a batch job storing results in a database soon) treat
403/429 specifically as "retry later, record nothing" — folding different
failures into one generic error would silently misrecord a publisher block as
a fact about the article:

| Situation | `status` | Notes |
|---|---|---|
| Upstream returned a real HTTP status (403, 404, 429, ...) | that status | passed through unchanged |
| Upstream unreachable (DNS failure, connection refused, timeout) | `null` | this service's own HTTP status is `502`; `status: null` in the body means "we never got a response at all" |
| Fetched fine, extracted nothing (login/cookie wall, JS-only render) | the upstream's real status (usually `200`) | uses the no-usable-content error above, not a generic failure |
| Blocked by the target host's `robots.txt` | `403` | we never contacted the host |
| Throttled by our own per-host rate limiter | `429` | we never contacted the host this time; try again shortly |
| URL resolves only to a private or reserved address | `null` | `errorCode: "ERR_BLOCKED_ADDRESS"`; we refused to connect. See [Private addresses](#private-addresses-are-refused) |

An unreachable-host response also carries **`errorCode`**: Node's code for
why the connection failed, e.g. `ENOTFOUND` (no DNS record), `ECONNREFUSED`,
`UND_ERR_CONNECT_TIMEOUT`, `ECONNRESET`, or a certificate error such as
`CERT_HAS_EXPIRED`. `error` alone is useless for this: Node reports nearly
every connection failure as the same `"fetch failed"`. `errorCode` is `null`
when no code is available, including our own overall timeout (`error` then
reads `"Request to source timed out"`).

```json
{ "content": null, "error": "fetch failed", "errorCode": "ENOTFOUND", "status": null }
```

It exists so a caller can tell a dead domain from a blip. Retrying
`ENOTFOUND` or a certificate error reproduces it every time; the batch client
(`core/worker.js` in citation-checker-script) skips the retry for those and
goes straight to its Wayback fallback.

The service's own outer HTTP status mirrors the JSON body's `status` field
whenever that field is a number (including robots.txt blocks and our own
rate-limit responses), and is `502` when it's `null`. The client's own
parsing reads `data.status` first and only falls back to the transport-level
status if that field is missing, so either way is safe to depend on.

## Behavior carried over from the reference Worker

- HTML extraction returns the page's visible text, as the Worker does
  (strip scripts, styles, `<nav>`, `<header>`, `<footer>` and tags), with
  entities fully decoded. Unlike the Worker, it prefixes a publication-date /
  byline / site header read from the page's metadata, and uses
  [`@mozilla/readability`](https://github.com/mozilla/readability)'s article
  selection for pages too long to return whole — see [Extraction](#extraction).
- PDF extraction uses [`unpdf`](https://github.com/unjs/unpdf), the same
  library the Worker uses, including per-page extraction when `page` is
  given. Every PDF document is explicitly cleaned up and its loading task is
  destroyed after success, invalid-page errors, parser errors, timeouts, and
  client disconnects; this releases PDF.js page/operator/font caches and
  worker resources.
- The 100,000-character truncation cutoff matches the Worker's
  `.substring(0, 100000)` exactly.

## Memory: what killed this service, and what bounds it now

Read this before touching `src/parseDocument.js`, before raising
`MAX_PARSE_BYTES`, and before reintroducing `new JSDOM()` anywhere in the
request path.

**The symptom.** The web pod was crash-looping: 27 restarts in 2 days, exit
139, `FATAL ERROR: Ineffective mark-compacts near heap limit` at 254 MB, with
hundreds of `Could not parse CSS stylesheet` lines ahead of each trace. During
each restart the front proxy has no backend and answers 502, so a batch sweep
saw its fetch failure rate climb from 13% to 60% over a few hours. That looks
exactly like a degrading upstream, or like us overloading something, and is
neither — it is one process crossing more and more restart windows. The tells:
identical URLs that returned 200 earlier returning 502 later, many unrelated
domains failing at once, and a `RESTARTS` count climbing in `kubectl get pods`.

Four things were wrong, found in that order, each after the previous fix
failed to stop the crash loop. The fourth is the one that was killing it by
the end — and it was introduced by the fix for the first.

### 1. Churn: a jsdom Window per page

`new JSDOM(html, { url })` builds a Window/browsing context per page — CSSOM,
timers, navigator — and each one is ~1.8 MB of garbage that only a full
mark-compact with idle time retires.

It is **not** a permanent leak. A tight synchronous loop appears to leak
1.76 MB/page and never plateau, but that is a measurement artifact: two
`global.gc()` calls are not enough to retire a backlog of detached V8 contexts.
Given ~20 GC rounds with idle time between them, V8 reclaims nearly all of it
(16 KB/page residual), and the service under request load — which has idle time
by construction — measured flat with the old code too. So this alone does not
crash anything.

What it does is put 1.8 MB of pressure per request on a heap that (2) was
already driving to its ceiling. `src/parseDocument.js` builds exactly one
Window for the life of the process and parses every page into a fresh,
window-less `Document` with that Window's `DOMParser` — the same Document type
a browser hands Readability. It is ~2x faster per page, and extraction output
is byte-identical across article, JS-shell, malformed, fallback and
metadata-header cases.

**This fix introduced cause 4 below.** The "0.006 MB/page retained" this
section used to claim was measured against a 3 KB synthetic fixture; against
real pages the shared parser retains 10.83 MB/page, because it never let go of
the documents it made. Keep the shared Window — it is still the right call —
but read §4 before touching it.

`JSDOM.fragment()` — the fix citation-checker-script's batch pipeline used for
the same jsdom cost — is not available here: it returns a `DocumentFragment`,
and Readability requires a real `Document`. Recycling the shared Window
periodically is worse than not, measured: building a replacement costs more
than the residual it reclaims (10.7 vs 5.1 KB/page).

### 2. Peak: extraction costs ~130 MB of heap per MB of markup

This is the crash. Peak heap while extracting **one** page, `heapUsed` sampled
every 2 ms, dense markup (the bad case):

| HTML | Peak | | HTML | Peak |
|---|---|---|---|---|
| 128 KB | +33 MB | | 1 MB | +140 MB |
| 256 KB | +46 MB | | 2 MB | +269 MB |
| 512 KB | +70 MB | | 5 MB | process dies |

`MAX_HTML_BYTES` is 20 MB, so a single large page could demand ~2.6 GB against
a ~256 MB Node heap. No accumulation required, nothing that more uptime or more
GC improves, and nothing specific to jsdom — the regex fallback peaked at
+262 MB on a 20 MB page, because each `.replace()` in the chain allocates
another copy of the string.

Reproduced end-to-end against the real server at `--max-old-space-size=256`,
serving pages the download cap allows:

```
              before the fix              after the fix
0.5 MB page   200, heap 113 MB            200, heap 108 MB
  1 MB page   200, heap 177 MB            200, heap 106 MB
  2 MB page   200, heap 172 MB            200, heap 118 MB
  4 MB page   FATAL heap OOM, pod gone    200, heap 112 MB
  8 MB page   —                           200, heap 108 MB
```

Every one of those pages still returns the full 100,000 characters of content.

Run `npm run test:memory` for the mixed HTML/PDF retained-memory regression.
It performs 1,000 extractions (20% PDFs), forces collection at 50-request
sample boundaries, prints RSS, heap used/total, external and ArrayBuffer
memory, request/PDF counts and retained heap per request as JSON, and fails if
the second-half heap slope is not bounded.

So `prepareMarkup()` bounds what either extraction path is allowed to see:
scripts, stylesheets and comments are dropped first — pure weight for a text
extractor, and on a modern news page the inline JSON state blob is often most
of the bytes — and whatever is still over `MAX_PARSE_BYTES` (512 KB) is cut at
a tag boundary. Because the strip runs before the cut, a page that is mostly
script keeps its whole article.

**Raising `MAX_PARSE_BYTES` costs ~130 MB of peak heap per MB.** Do not raise
it without giving the webservice proportionally more memory, and re-run
`test/parseDocument.test.js` after you do.

It costs real articles nothing: output is capped at `MAX_CONTENT_CHARS`
(100,000) anyway, and 128 KB of article-dense markup already yields more text
than that. When a page *is* cut for size, the response says so —
`truncated: true`, the same flag the 100,000-character cut sets, because
"we did not read all of this source" is a fact the citation verifier acts on.

### The instrumentation (temporary)

**After** the parse budget and the shared-Window parser were deployed
(digest `198d71de`, confirmed by the absence of `Could not parse CSS
stylesheet` in the logs), the pod still filled a **1 GB heap in 22 minutes**
and died the same way. So a second, larger source of growth exists that none
of the measurements above found — on the order of a megabyte per request,
roughly 100x the Window churn that was fixed.

Every reproduction that failed to find it shares one flaw: they hit **one
local plain-HTTP origin**. Production hits thousands of distinct HTTPS
origins, close to one new origin per request for a citation sweep. That gap
covers undici's per-origin connection pools and TLS state, and the two Maps
in this process that grow once per origin and are never evicted.

Rather than guess between those, `src/metrics.js` measures. It adds:

- a `[mem]` line every `MEM_LOG_EVERY` requests (default 50, `0` to disable);
- `GET /metrics`, the same numbers as JSON, pollable at any time.

```
[mem] req=500 (+50 in 61s) ok=412 http=61 net=27 robots=0 rl=0 cached=0
      nocontent=9 pdf=3 bytes=612.4MB (+58.1MB) rtxt=487/31.2MB(max 486KB)
      hosts=robots:500/rKB:8104/rEvict:31/limiter:14
      rss=712.3MB heap=604.1/1024.0MB ext=18.2MB ab=2.1MB
      | retained +42.8MB = +0.856MB/req
```

Reading it:

| If growth tracks | Then it is | Look at |
|---|---|---|
| `req` | per-request retention | what a request holds after it returns |
| `hosts` | per-origin retention | `robots.js`'s cache, `rateLimiter.js`'s Maps, undici's pools |
| `bytes` | what we read, not how often | buffers and extracted strings |
| `rtxt` | what we read *and kept* per origin | `robots.js` — and note `bytes` never counted this |

Two fields deserve their own note, because the first production reading of
this line was misread without them.

**`robots=` and `rtxt=` are unrelated numbers.** The first is how many requests
were blocked by a `robots.txt`; the second is how many `robots.txt` files this
process fetched, their total size, and the largest single one.

**`bytes` is the target body only.** `robots.txt` is fetched by `src/robots.js`,
never reached that counter, and in a sweep there is close to one per request —
fetched, parsed, and (before the ceilings below) kept for the life of the
process. So a reading like *"151 MB retained over 50 requests, and we only
downloaded 8.4 MB"* compares retention against a number that excluded a whole
class of downloads. `rtxt` closes that gap; `rKB` and `rEvict` in the `hosts`
gauge say what the cache is holding now and how much it has had to throw away.

If the ceilings are what flattens the curve, `rEvict` climbs while `robots`
sits at `ROBOTS_CACHE_MAX`. If the heap still grows with those parked, the
retention is undici's per-origin state or something per-request — which is
what the `req` row is for.

**Ignore the first line or two** — V8 code objects, Readability's regex caches
and the shared parser Window are one-off costs that land in the first
interval and would otherwise read as a huge per-request figure.

This is scaffolding, not a feature. Once the growth is identified and fixed,
deleting `src/metrics.js`, `test/metrics.test.js`, the `MEM_LOG_EVERY` entry
in `src/config.js`, the `bytes` field in `src/fetchTarget.js`, the
`recordRobotsFetch()` call in `src/robots.js` and the calls in `server.js`
should leave no trace. The *ceilings* below are not scaffolding and stay.

If a heap snapshot is wanted instead, `NODE_OPTIONS=--heapsnapshot-near-heap-limit=1`
as a Toolforge envvar makes the next OOM dump one — but it writes a file about
the size of the heap (~1 GB) into the pod's working directory as it dies, so
check disk before enabling it.

### 3. Per-origin retention: the caches that never evicted

`src/robots.js` and `src/rateLimiter.js` kept per-host `Map`s with no eviction
at all. The README used to write that off as "bounded by how many distinct
hosts a process sees... not a crash risk at this scale," and that reasoning has
one bad assumption in it: for a citation sweep, *distinct hosts seen* is
approximately *requests served*. The bound was the request count.

Size per entry was the other half of the mistake. A `robots.txt` is not a
small file at every publisher — hundreds of KB is ordinary, and
`robots-parser` turns each line into a rule object, so the retained form is
some multiple of that again. One per new origin, kept forever, is a per-request
retention wearing a per-origin disguise.

Both are now capped:

| Structure | Ceiling | Evicts |
|---|---|---|
| `robots.js` parser cache | `ROBOTS_CACHE_MAX` (500 origins) **and** `ROBOTS_CACHE_MAX_BYTES` (8 MB of source) | expired entries first, then least-recently-used |
| `rateLimiter.js` `nextAvailableAt` / `backoffUntil` | `HOST_STATE_MAX` (5,000) | expired entries; the ceiling is a backstop that should never bind |

Both ceilings are needed on the robots cache: a count alone does not bound
memory (500 fat files are not 500 thin ones), and a byte budget alone would
allow tens of thousands of tiny entries.

The rate limiter's sweep is not really an eviction policy. Both its Maps hold
`host -> timestamp`, and an entry whose timestamp has passed is
indistinguishable from an absent one — a reservation in the past imposes no
wait, an expired backoff blocks nothing. Dropping those costs nothing at all,
and it is what keeps the Maps at the *working* set (hosts seen in the last
second, or backed off in the last 30) instead of every host ever seen.

**This is a bound, not yet a diagnosis.** It removes a structure that was
provably growing without limit and makes the `[mem]` line's `rtxt` / `rKB` /
`rEvict` fields say how much it was actually holding. If the heap curve goes
flat, that was it; if it doesn't, the same line now points at undici's
per-origin pools or at something per-request, with one hypothesis eliminated
rather than assumed.

### 4. Retention: the shared parser kept every document it made

**This is what was killing the pod once (1), (2) and (3) were fixed**, and it
came in with the fix for (1).

A `Document` produced by the shared `DOMParser` stays reachable from the Window
that owns that parser — and that Window is deliberately immortal. So every page
the service had ever parsed was still in the heap. Measured over real-shaped
pages (~160 KB), retained heap per page:

| Arrangement | Retained |
|---|---|
| Shared parser, as it was | **10.83 MB/page** |
| Shared parser + `releaseDocument()` | **0.00 MB/page** |
| A fresh `new JSDOM()` per page (what the shared parser replaced) | 0.60 MB/page |

The shared Window was introduced to save 1.8 MB/page of *garbage*. It does. It
also made *retention* 18x worse than the thing it replaced, and retention is
what kills a pod — garbage is reclaimed, retained objects are not.

`releaseDocument(doc)` empties the document (`doc.replaceChildren()`), which is
enough: the nodes become collectible while the parser stays warm. It runs two
ways on purpose. `parseDocument()` releases the previous document on every
call, so forgetting costs one retained document rather than one per page; and
`extractHtml()` releases in a `finally`, so the memory goes back at the end of
a request instead of at the start of the next one.

**Why nothing caught it for so long.** Two measurement traps, both worth
recognising again:

1. **The fixture was too simple.** `scripts/load-memory.js` reported
   0.0005 MB/request over 1,000 extractions. Its fixture is ~3 KB — one
   heading, one paragraph, no nesting, no attributes. Retention here is per DOM
   *node*, so a 40-node page hides what a 20,000-node page shows. A fixture can
   be wrong by being simple, not just by being small.
2. **Readability was cleaning up the evidence.** `_grabArticle` strips the
   document it is handed down to the article, so a page that reaches
   Readability leaves a husk — 0.04 MB/page instead of 10.83. The existing
   retained-per-page test measured `extractHtml`, so it measured the masked
   path and passed. The pages that retain in full are the ones that *skip*
   Readability: JS-only shells, non-article pages, malformed markup, anything
   taking the regex fallback. In production those are most of them, which is
   why the live `[mem]` line showed a mixed 2-3 MB per successful extraction
   rather than a clean 10.8.

`test/parseDocument.test.js` pins all of it: two structural tests (the previous
document is emptied; `releaseDocument` is idempotent and null-safe) and one
measuring test that parses *without* Readability, over a deliberately
node-dense fixture. All three fail against the unreleased shared parser — the
measuring one at 23.5 MB/page — and the pre-existing `extractHtml` test passes
against it, which is exactly the point.

### Reproducing it locally: `npm run fixtures` && `npm run leak`

Cause 4 was found by making the leak reproducible off the pod. Two scripts:

```sh
npm run fixtures            # save real pages to test/fixtures/pages (gitignored)
npm run leak                # 400 extractions, retained heap per extraction
npm run leak -- --stage parse          # bisect: which stage holds it
npm run leak -- --parser fresh         # A/B the shared Window against per-page
npm run leak -- --snapshot-at 100      # dump a heap snapshot at +100 MB
```

`--stage` runs progressively more of the pipeline over the same pages —
`regex`, `parse`, `readability`, `full` — so the first stage that retains is
the one holding the memory. That is what turned "extraction leaks" into
"`parseDocument` leaks and Readability hides it" in about two minutes.

`--snapshot-at N` writes a `.heapsnapshot` when retained heap crosses N MB.
Open it in Chrome DevTools → Memory → Load and sort by Retained Size; the entry
holding one object per extraction is the leak. The file is roughly the size of
the heap it captured, so mind the disk.

**Capture real pages.** `npm run leak` refuses to run without fixtures rather
than falling back to a synthetic page, because a synthetic page is how this
went unnoticed. `npm run fixtures` takes a file of URLs as its first argument
(one per line) if the built-in list does not match what your traffic looks
like.

### What is still unbounded

`MAX_PDF_BYTES` is 25 MB and the PDF path (`unpdf`) has no equivalent parse
budget. It has not been measured, and it is the obvious next place to look if
the pod dies again on a URL ending in `.pdf`.

undici's per-origin connection pools and TLS state, underneath `fetch`, are
not bounded by anything in this repo. A sweep opens one per new origin.

## Extraction

An HTML page comes back as its **crude text** — every visible string, minus
scripts, styles, `<nav>`, `<header>` and `<footer>` — preceded by a header of
whatever publication metadata the page carries:

```
Published: 2026-08-23T07:41:00-07:00
By: Chance Miller | Aug 23 2026 - 7:41 am PT
Site: 9to5Mac

Here’s what people who have used the iPhone Ultra like most | 9to5Mac Here’s what …
```

[Readability](https://github.com/mozilla/readability) is used for two things
only: reading that metadata, and choosing what to keep when the crude text
would not fit under `MAX_CONTENT_CHARS` (100,000) — there its article
selection decides where the budget goes, instead of the cut landing wherever
it lands.

### Why not return Readability's article text

This service used to. Readability is a reader view: it keeps the block it
judges to be the article and discards the rest, and what it discards includes
exactly the things a citation is often checked against — bylines and
datelines (`_grabArticle` removes anything matching
`/byline|author|dateline|writtenby|p-author/i`, and anything outside the
selected container), info panels ("1B+ Downloads" on a Google Play page),
and content in `aria-hidden` panels expanded by script. A missing date is
not cosmetic: the verifier reports a claim it cannot find support for as
**the citation failing**, not the fetcher. A Sunshine State News report of
an election result (Drupal, byline `div.submitted`) and two BBC articles all
lost their only displayed date this way, and claims dated to them came back
"not supported" or "partially supported".

Patching that per CMS — a selector for Drupal's byline, another for the
next site — never ends. The model reading the text copes with leftover
navigation and captions far better than it copes with a missing fact.

### The evidence (2026-10-02)

Every source in citation-checker-script's benchmark was fetched the same
day through the Worker (crude) and through this service (Readability), and
each version run through the verifier with gpt-oss-20b. Scored on the 129
rows where both fetches and every model call succeeded:

| Text the model saw | Exact verdict | Failing citations caught | Good citations flagged |
|---|---|---|---|
| Crude | 79 | 68/74 | 23/55 |
| Readability (run 1) | 82 | 70/74 | 25/55 |
| Readability (run 2) | 81 | 70/74 | 26/55 |
| **Crude + metadata header** (this design) | **85** | 69/74 | **22/55** |

The overall gaps are within noise — the two Readability runs saw identical
text and still disagreed on 18 rows. What is not noise is where the dates
went. Of the claims naming a month and year, each extraction lost three the
other kept: Readability dropped dates shown in visible bylines, and the crude
text lacked dates that exist only in metadata. The combined text kept all six,
and the model got all six right.

### The metadata header

- **Published** — Readability's `article.publishedTime` (JSON-LD
  `datePublished`, `article:published_time`, `parsely-pub-date`), else other
  publication `<meta>` tags (`itemprop="datePublished"`, `DC.date.issued`, …),
  else RDFa/microdata on any element (`property="dc:date"`,
  `schema:datePublished`, …), else a `<time datetime>` inside a byline-ish
  container or a `<header>`.
- **By** — the byline element's full text, captured before Readability runs
  and widened to its parent when that parent is also short, since markup like
  `<div class="meta"><a rel="author">Name</a> | Aug 23 2026</div>` puts the
  date beside the author link. Kept verbatim rather than date-parsed, since
  this service follows citations in every language. Mostly redundant with the
  body, but not when the byline sits inside an `<header>` element, which the
  crude text strips along with the site banner.
- **Site** — `og:site_name` and equivalents.
- It goes at the **front** so it survives truncation.
- **Modification dates are never used.** Presenting a "last updated" stamp as
  the publication date trades a missing fact for a wrong one. An unqualified
  `time[datetime]` search is avoided for the same reason — it returns dates
  the article is *about*.
- No header is emitted for a page Readability judges not to be an article.

JSON-LD blocks survive `prepareMarkup()`'s script strip for this reason. They
did not until 2026-10-02: every `<script>` was dropped before parsing, so
Readability never saw a JSON-LD `datePublished` and the most common source of
publication dates silently produced none.

## Politeness

Fetches from Toolforge originate from Wikimedia IP space, which raises the
stakes on being a good citizen:

- Descriptive `User-Agent` with a contact URL (see `src/config.js`).
- `robots.txt` is fetched and respected per host, cached for an hour.
- Per-host pacing (minimum gap between requests to the same host) with a
  cooldown after a host returns 429, so we don't hammer a host that's asked
  us to slow down.
- Rate-limit responses are surfaced to the caller as a real 429 rather than
  retried silently.
- One kept-open connection to web.archive.org (`src/keepAlive.js`, made in
  `src/safeFetch.js` with the same private-address guard). It limits
  *new* connections per address, about 20 in 40 seconds and then about a
  minute of refusals, and every Toolforge tool shares one outgoing address,
  so other tools spend the same allowance. Requests over a connection that is
  already open don't count. An undici Agent closes an idle connection after
  4 seconds by default; this one stays open for a minute between requests. A
  refused connection is not retried here: the caller pauses (in
  citation-checker-script, `service/host-pool.js`).

Per-host pacing/backoff is in-process state — fine for a single Toolforge
webservice replica, but it doesn't coordinate across replicas if this is ever
scaled beyond one.

## Private addresses are refused

This service fetches any URL anyone gives it and returns what it read, so
without a guard it is a window onto Toolforge's internal network (the shared
Redis, the Kubernetes API, the cloud metadata service at 169.254.169.254,
other tools' internal ports). `src/safeFetch.js` refuses to connect to
private, loopback, link-local, carrier-grade-NAT, multicast and other
reserved IPv4 and IPv6 ranges, for the page fetch and the `robots.txt` fetch
alike.

The check runs in the connection layer, on the address the socket is about to
connect to, rather than on the URL. That is what makes it hold against the
usual workarounds: every redirect hop is checked, a hostname whose DNS changes
between check and connect can't slip through, and numeric spellings like
`http://2130706433/` are normalized to `127.0.0.1` before they get there. A
hostname that resolves to both public and private addresses is connected only
to the public ones.

A refused URL is reported like an unreachable one, `status: null` and HTTP
`502`, with `errorCode: "ERR_BLOCKED_ADDRESS"`, and cached like `ENOTFOUND`.

## Caching

Responses are cached in Redis, keyed on the normalized target URL plus the
optional page number. This makes repeated fetches of the same source (across
articles, or across benchmark runs) free after the first hit, and reproducible
for benchmark comparisons.

- Successful upstream responses (`2xx`) cache for 24h (`CACHE_TTL_OK_SECONDS`).
- Other real upstream statuses (403, 404, robots.txt blocks, ...) cache for
  1h (`CACHE_TTL_ERROR_SECONDS`) — treated as a "fact about the world" worth
  remembering, but for less long, since a paywall or a rate limit can lift.
- Unreachable-host results (`status: null`) and our own rate-limit refusals
  are not cached — most are transient by nature. The exception is a failure
  that describes the publisher's own setup rather than the network between
  us: `errorCode` `ENOTFOUND` or a TLS/certificate error. Those cache for 1h,
  like a 404 (`src/networkError.js`). Refused connections and connect
  timeouts stay uncached: a server mid-restart, or an egress blip on our side,
  looks the same, and caching it would stretch seconds of outage into an hour.
- If Redis is unreachable at startup, the service still starts; it just runs
  without a cache (logged once, not a hard failure).

## Out of scope

- **Google Books skip** — handled client-side (`isGoogleBooksUrl` in the
  userscript); this service never receives those URLs.
- **Wayback/Internet Archive fallback orchestration** — also client-side.
  When a live fetch fails, the client itself queries archive.org and, if a
  snapshot exists, calls this service again with a
  `web.archive.org/web/<timestamp>id_/<original-url>` URL — just another URL
  to fetch, no special-casing needed here.
- **LLM routing of any kind** — that's `llm-router`, a separate Toolforge tool.
- **`/log`** — the Worker's telemetry endpoint (writes verification results
  to Postgres) is left on the Cloudflare Worker for now; it isn't fetching,
  and is likely to be superseded by a proper findings database later.

## Configuration

All via environment variables (Toolforge envvars, never committed files):

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | *(set by Toolforge)* | listen port |
| `REDIS_URL` | `redis://redis.svc.tools.eqiad1.wikimedia.cloud:6379` | Toolforge's shared Redis instance ([Help:Toolforge/Redis](https://wikitech.wikimedia.org/wiki/Help:Toolforge/Redis)). The old default, `tools-redis:6379`, is not on that page. `GET /metrics` reports `"cache"` so a cache-less service is visible |
| `CACHE_KEY_PREFIX` | `source-fetcher:` | prefix on every cache key. **Set a random one in production**: the shared Redis has no access control, so a guessable prefix lets another tool plant text under a source URL's key. `toolforge envvars create CACHE_KEY_PREFIX "source-fetcher:$(openssl rand -hex 16):"` |
| `DISABLE_CACHE` | unset | set to `1` to run without a cache |
| `ALLOW_PRIVATE_ADDRESSES` | unset | set to `1` to let the service fetch private and internal addresses. **Tests and local development only — never on Toolforge.** See [Private addresses](#private-addresses-are-refused) |
| `FETCH_TIMEOUT_MS` | `20000` | upstream fetch timeout (connect + body read) |
| `MAX_HTML_BYTES` | `20971520` (20 MB) | HTML **download** size guard |
| `MAX_PDF_BYTES` | `26214400` (25 MB) | PDF download size guard |
| `MAX_PARSE_BYTES` | `524288` (512 KB) | how much markup we extract text from, after scripts/styles/comments are dropped. A **memory** limit — costs ~130 MB of peak heap per MB. [Read this first](#memory-what-killed-this-service-and-what-bounds-it-now) |
| `HOST_MIN_INTERVAL_MS` | `1000` | minimum gap between requests to the same host |
| `HOST_MAX_QUEUE_WAIT_MS` | `8000` | how long a request may queue before we give up and return 429 |
| `HOST_BACKOFF_MS` | `30000` | cooldown for a host after it returns 429 |
| `ROBOTS_TIMEOUT_MS` | `5000` | timeout for fetching `robots.txt` |
| `ROBOTS_CACHE_TTL_MS` | `3600000` | how long a host's `robots.txt` is cached |
| `ROBOTS_CACHE_MAX` | `500` | most origins kept in the parsed-`robots.txt` cache |
| `ROBOTS_CACHE_MAX_BYTES` | `8388608` (8 MB) | most `robots.txt` source bytes held at once. Both ceilings apply; see [Memory](#memory-what-killed-this-service-and-what-bounds-it-now) |
| `HOST_STATE_MAX` | `5000` | backstop on the rate limiter's per-host Maps. Expired entries are swept first, so this should never bind |
| `CACHE_TTL_OK_SECONDS` | `86400` | cache TTL for successful upstream responses |
| `CACHE_TTL_ERROR_SECONDS` | `3600` | cache TTL for real (non-null) error statuses |
| `MEM_LOG_EVERY` | `50` | emit a `[mem]` line every N requests; `0` disables it (`/metrics` still works). [Temporary](#the-instrumentation-temporary) |

## Development

```sh
npm install
npm start          # reads PORT (defaults to 8080), REDIS_URL, etc.
npm test           # runs test/e2e.test.js against a local fixture server
```

Memory work has two entry points beyond `npm test`: `npm run test:memory` (the
retained-memory regression, synthetic fixture) and `npm run fixtures` +
`npm run leak` (the real-page leak hunt — see
[Reproducing it locally](#reproducing-it-locally-npm-run-fixtures--npm-run-leak)).
Prefer the latter when chasing something the former says is not there.

`test/extractHtml.test.js` covers text extraction directly — the byline/date
shapes above, the metadata header, crude-text extraction, and truncation.
It needs no network and no Redis, so `npm run test:unit` runs anywhere.

`test/parseDocument.test.js` covers HTML parsing and the two memory bugs behind
the crash loop (see [Memory](#memory-what-killed-this-service-and-what-bounds-it-now)):
the size bound on what reaches a parser, the one-Window-per-process property,
and two measuring tests — peak heap for a single oversized page, and heap
retained per page. `node --test` doesn't run with `--expose-gc`, so those two
ask V8 for a GC directly and skip themselves if they can't get one. They take a
few seconds — they parse an 8 MB page and then 150 normal ones — which is why
this is the one unit test file that isn't instant.

`test/metrics.test.js` covers the diagnostic instrumentation — that counters
count, that the deltas are per-interval rather than cumulative (a cumulative
delta would make MB/req appear to fall as the process aged, which is exactly
backwards), and that a throwing gauge costs a field in a log line rather than
somebody's request.

`test/e2e.test.js` spins up a local fixture "publisher" server
(`test/fixtures-server.js`) and exercises the full pipeline against it —
HTML extraction, PDF extraction (against a bundled sample PDF), the
refused/dead/no-content status contract, robots.txt blocking, rate limiting,
CORS preflight, and caching. It needs a Redis reachable at `REDIS_URL`
(defaults to `redis://127.0.0.1:6399` for the test run) since it also
exercises the cache.

This sandbox's own network egress is restricted to an allowlist that doesn't
include arbitrary publisher URLs, so the automated tests use the local
fixture server rather than real internet URLs. Before flipping any live
traffic onto this service, smoke-test it manually against a few real URLs
(a live HTML page, a PDF, and a URL that's known to 403) from an environment
with normal internet access, or from Toolforge itself post-deploy.

`scripts/inspect-url.js` is that smoke test, for one URL at a time:

```sh
node scripts/inspect-url.js https://example.com/some-article
```

It prints the extraction path taken, every date-ish `<meta>` tag on the page,
what Readability reports for title/byline/publishedTime/siteName, and the
header this service would return — which is what answers "would the
publication date survive on *this* page?".

### Don't use Firefox Reader View to check this

**Firefox Reader View is Readability**, which makes it look like a free way to
see what this service gets. It is not, in either direction — use the script.

Reader View renders the domain, title, byline, reading time and body. It has
no publication-date element at all, so a date is only ever visible because it
rode along in the byline or the body. Which of those happens is decided by
markup you cannot see:

| Markup | Reader View byline | Date in body | Date visible |
|---|---|---|---|
| A — the container itself carries `class="author-byline"` | `Chance Miller \| Aug 23 2026` | no | yes, in the credits |
| B — outer `class="meta"`, inner `<a rel="author">` (9to5Mac) | `Chance Miller` | no | **no** |
| C — as B, plus `<meta name="author">` | `Chance Miller` | no | **no** |
| D — as A, plus `<meta name="author">` | `Chance Miller` | yes | yes, in the body |
| E — date written as prose (Reuters' `Sept 9 (Reuters) -` dateline) | `null` | yes | yes, in the body |
| F — date only in `<meta>` | `null` | no | **no** |

Two rules drive the whole table. First, `_isValidByline` matches the *first*
node with `rel="author"`, `itemprop=author` or a byline-ish class, under 100
chars — so whether the date rides along depends on whether that node is the
container holding name *and* date (A) or an inner link holding just the name
(B). Second, `_grabArticle` only strips a byline node when it has no byline
from metadata:

```js
if (!this._articleByline && !this._metadata.byline && this._isValidByline(node, matchString))
```

which is why adding `<meta name="author">` makes the visible byline *survive
in the body* (D vs A). A tag about the author decides whether the date is
deleted.

The trap for anyone checking by eye is row **A**: Reader View shows the date,
but the pre-fix service still lost it, because the date was in
`article.byline` and only `textContent` was returned. A date on screen never
meant the fetcher had it. `scripts/inspect-url.js` reports `byline` and
`publishedTime` separately, which is the distinction Reader View collapses.

## Toolforge deployment

```sh
ssh <shell-user>@login.toolforge.org
become source-fetcher
toolforge build start https://github.com/alex-o-748/tf-source-fetcher
toolforge build show                      # wait for success
toolforge webservice buildservice start
```

Runtime: Node 22.19+ (undici 8 needs it; the live build ran Node 26 on
2026-12-12) via Toolforge's buildpack-based build service. `Procfile`
declares `web: node server.js`; the platform assigns `PORT`.

### When callers report a rash of 502s

Check whether the pod is alive before you believe anything about upstreams:

```sh
become source-fetcher
kubectl get pods                                  # RESTARTS and AGE
kubectl describe pod <pod> | grep -A6 "Last State"
kubectl logs <pod> --previous --tail=50           # the trace from the crash
```

A climbing `RESTARTS` count means the 502s are this service being down, not the
sources refusing us — every request in flight during a restart gets one. Note
the caller sees the same 502 either way, so a client-side failure *rate* can't
distinguish them; the restart count can. `Exit Code: 139` with a
`FATAL ERROR: Ineffective mark-compacts near heap limit` in the previous logs
is the heap ceiling, and the ceiling is set by the webservice's memory
allocation (Node sizes its old space from what the container gives it) —
`toolforge webservice restart --mem 2Gi` raises it, which buys headroom but
fixes nothing on its own. See
[Memory](#memory-what-killed-this-service-and-what-bounds-it-now) for the two
causes that did this once already, and for what is still unbounded.

After deploying, smoke-test `GET /?fetch=<url>` against a live HTML page, a
PDF, and a URL that 403s, and confirm CORS preflight succeeds from an
`en.wikipedia.org` origin — then it's clear to wire into the userscript
(pointing `workerBase` at this service instead of the Cloudflare Worker)
and the batch job (see [Deployment status](#-deployment-status-live)
above).

## License

MIT — see [LICENSE](LICENSE).
