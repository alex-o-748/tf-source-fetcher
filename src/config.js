'use strict';

// Descriptive UA with a contact URL, per Wikimedia's bot-etiquette expectations
// (mirrors the style of LIFTWING_USER_AGENT in the reference public-ai-proxy Worker).
const USER_AGENT =
  'source-fetcher/1.0 (+https://github.com/alex-o-748/tf-source-fetcher; ' +
  'fetches citation sources for Wikipedia citation verification; running on Wikimedia Toolforge)';

module.exports = {
  PORT: process.env.PORT || 8080,

  USER_AGENT,

  // Text extraction is capped to match the tuning already established by the
  // reference Cloudflare Worker (public-ai-proxy's extractText / PDF path both
  // use `.substring(0, 100000)`).
  MAX_CONTENT_CHARS: 100000,

  // The client (core/worker.js) discards content.length <= 100 as unverifiable.
  MIN_CONTENT_CHARS: 101,

  // Network fetch of the upstream page/PDF, including reading the body.
  FETCH_TIMEOUT_MS: Number(process.env.FETCH_TIMEOUT_MS) || 20000,

  // robots.txt lookups should be quick; a slow/hanging robots.txt shouldn't
  // block the actual fetch for long.
  ROBOTS_TIMEOUT_MS: Number(process.env.ROBOTS_TIMEOUT_MS) || 5000,
  ROBOTS_CACHE_TTL_MS: Number(process.env.ROBOTS_CACHE_TTL_MS) || 60 * 60 * 1000,

  // Ceilings on the parsed-robots.txt cache. A citation sweep sees close to one
  // new origin per request and this Map evicted nothing, so it was a retention
  // that grew for the life of the process — and an entry is not small:
  // publishers ship robots.txt at hundreds of KB, which robots-parser turns
  // into a rule object per line.
  //
  // Both ceilings are needed. The count alone does not bound memory (500 fat
  // files is not the same as 500 thin ones); the byte budget alone would let
  // one process hold tens of thousands of tiny entries. BYTES counts the
  // *source* text, which is a proxy for the parsed form, not a measurement of
  // it — the parsed objects are some multiple of it. Sized to stay small
  // against a 256 MB heap even if that multiple is 10x.
  ROBOTS_CACHE_MAX: Number(process.env.ROBOTS_CACHE_MAX) || 500,
  ROBOTS_CACHE_MAX_BYTES: Number(process.env.ROBOTS_CACHE_MAX_BYTES) || 8 * 1024 * 1024,

  // Response body size guards. Toolforge gives this tool a heavier memory
  // budget than the other two tools specifically for PDF parsing / large
  // buffers, so these are a bit more generous than the Worker's 10 MB PDF cap.
  //
  // Note these bound the *download*, not the parse. Accepting 20 MB of HTML is
  // fine; handing 20 MB of HTML to a DOM parser is not — see MAX_PARSE_BYTES.
  MAX_HTML_BYTES: Number(process.env.MAX_HTML_BYTES) || 20 * 1024 * 1024,
  MAX_PDF_BYTES: Number(process.env.MAX_PDF_BYTES) || 25 * 1024 * 1024,

  // How much markup we are willing to extract text from, after scripts,
  // stylesheets and comments have been dropped. This is a memory limit, not a
  // content one: extraction costs roughly 130 MB of peak heap per MB of
  // markup, so on a pod whose Node heap ceiling is ~256 MB, one 2 MB page is
  // fatal. 512 KB is ~70 MB of peak in the worst (markup-dense) case, which
  // leaves room for concurrent requests. Raising this needs proportionally
  // more memory on the webservice — see the README before you do.
  //
  // It costs real articles nothing: output is capped at MAX_CONTENT_CHARS
  // above, and 128 KB of article-dense markup already yields more text than
  // that.
  MAX_PARSE_BYTES: Number(process.env.MAX_PARSE_BYTES) || 512 * 1024,

  // Per-host politeness: minimum gap between two outbound requests to the
  // same host, and how long a request may queue waiting for its turn before
  // we give up and tell the caller to retry later.
  HOST_MIN_INTERVAL_MS: Number(process.env.HOST_MIN_INTERVAL_MS) || 1000,
  HOST_MAX_QUEUE_WAIT_MS: Number(process.env.HOST_MAX_QUEUE_WAIT_MS) || 8000,
  // How long to back a host off after it returns a 429 to us.
  HOST_BACKOFF_MS: Number(process.env.HOST_BACKOFF_MS) || 30000,

  // Ceiling on the rate limiter's per-host Maps. Almost never reached: an
  // entry stops meaning anything once its timestamp passes, and the limiter
  // sweeps those, so the live set is "hosts with a reservation in the next
  // second or a backoff in the last 30" — tens, not thousands. This is the
  // backstop for the pathological case, and it is deliberately well above the
  // working set so that hitting it is a signal something else is wrong.
  HOST_STATE_MAX: Number(process.env.HOST_STATE_MAX) || 5000,

  // Diagnostic scaffolding: emit a `[mem]` line every N requests with process
  // memory, counters and the size of the per-origin caches. 0 disables the
  // periodic line (GET /metrics still works). See src/metrics.js for why this
  // exists and when to delete it.
  MEM_LOG_EVERY: Number(process.env.MEM_LOG_EVERY ?? 50),

  // Cache (Redis). Toolforge's shared instance, at the address
  // https://wikitech.wikimedia.org/wiki/Help:Toolforge/Redis gives for it
  // (checked 2026-10-05). The default used to be `tools-redis:6379`, which
  // that page does not list. An unreachable Redis, like DISABLE_CACHE=1 below,
  // means running without a cache, announced once at startup and invisible
  // afterwards — the live service ran that way unnoticed until 2026-10-05.
  // GET /metrics now reports the cache's state (src/cache.js status()).
  REDIS_URL: process.env.REDIS_URL || 'redis://redis.svc.tools.eqiad1.wikimedia.cloud:6379',
  // The shared instance has no access control: any tool can read or write any
  // key it can name. A guessable prefix would let another tool plant text
  // under a source URL's key, and this service would serve it as that
  // source's content. Set a random one in production, as the page above
  // recommends (KEYS and SCAN are disabled there, so it can't be listed):
  //   toolforge envvars create CACHE_KEY_PREFIX "source-fetcher:$(openssl rand -hex 16):"
  // Changing it starts the cache empty; nothing else is lost.
  CACHE_KEY_PREFIX: process.env.CACHE_KEY_PREFIX || 'source-fetcher:',
  CACHE_TTL_OK_SECONDS: Number(process.env.CACHE_TTL_OK_SECONDS) || 24 * 60 * 60,
  CACHE_TTL_ERROR_SECONDS: Number(process.env.CACHE_TTL_ERROR_SECONDS) || 60 * 60,
  // Disable caching entirely (e.g. for local dev without Redis) by setting
  // DISABLE_CACHE=1.
  CACHE_DISABLED: process.env.DISABLE_CACHE === '1',

  // Lets the service fetch private, loopback and other non-public addresses,
  // which it otherwise refuses (see src/safeFetch.js). For the end-to-end
  // tests and local development only, whose stand-in publisher is on
  // 127.0.0.1. Never set this on Toolforge: it reopens the service as a proxy
  // into Toolforge's internal network.
  ALLOW_PRIVATE_ADDRESSES: process.env.ALLOW_PRIVATE_ADDRESSES === '1',
};
