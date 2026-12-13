'use strict';

const { extractHtml } = require('./extractHtml');
const { decodeHtml } = require('./charset');
const { extractPdf, InvalidPageError } = require('./extractPdf');
const { networkErrorCode } = require('./networkError');
const { safeFetch, BLOCKED_ADDRESS_CODE } = require('./safeFetch');
const { drainSmallBody } = require('./keepAlive');
const {
  USER_AGENT,
  FETCH_TIMEOUT_MS,
  MAX_HTML_BYTES,
  MAX_PDF_BYTES,
  MIN_CONTENT_CHARS,
} = require('./config');

const NO_CONTENT_ERROR = 'Source content was empty or too short to verify';

function emptyResultBase(status, fetchedAt) {
  return {
    content: null,
    error: null,
    status,
    pdf: false,
    totalPages: null,
    page: null,
    truncated: false,
    fetchedAt,
  };
}

// Reads a response body while enforcing a byte cap, so a huge/streaming
// response can't exhaust memory before we get a chance to reject it.
async function readBodyWithLimit(response, maxBytes) {
  const reader = response.body && response.body.getReader ? response.body.getReader() : null;
  if (!reader) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      const err = new Error('Response too large');
      err.code = 'TOO_LARGE';
      throw err;
    }
    return buf;
  }

  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      const err = new Error('Response too large');
      err.code = 'TOO_LARGE';
      throw err;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function isPdf(targetUrl, contentType) {
  if (contentType && contentType.includes('application/pdf')) return true;
  try {
    return new URL(targetUrl).pathname.toLowerCase().endsWith('.pdf');
  } catch {
    return targetUrl.toLowerCase().endsWith('.pdf');
  }
}

// Performs the upstream fetch + extraction for one target URL. Does not
// touch the cache or the per-host rate limiter — the caller (server.js)
// handles those, since robots.txt / rate-limit checks must happen before
// this runs and the result needs to be cache-keyed by the caller.
//
// Returns one of:
//   { networkError: true, error, errorCode }         — upstream unreachable;
//                                                      errorCode per src/networkError.js
//   { invalidPage: true, error, status, totalPages }  — bad `page` for a PDF
//   { content, error, status, pdf, totalPages, page, truncated, fetchedAt }
//
// Every shape that got as far as reading a body also carries `bytes`, the
// size of that body — reported to src/metrics.js and nothing else.
async function fetchAndExtract(targetUrl, pageParam, { signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  let bytes = 0;

  let response;
  try {
    // safeFetch: public addresses only, and one kept-alive connection for
    // web.archive.org (src/safeFetch.js, src/keepAlive.js).
    response = await safeFetch(targetUrl, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/pdf,*/*',
      },
    });
  } catch (e) {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    if (e.name === 'AbortError') {
      return { networkError: true, error: 'Request to source timed out', errorCode: null };
    }
    const errorCode = networkErrorCode(e);
    if (errorCode === BLOCKED_ADDRESS_CODE) {
      // undici's own message is a bare "fetch failed"; say why.
      return {
        networkError: true,
        error: 'Source URL points to a private or reserved network address',
        errorCode,
      };
    }
    return { networkError: true, error: e.message || 'Network error', errorCode };
  }

  const fetchedAt = new Date().toISOString();
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const pdf = isPdf(targetUrl, contentType);

  if (!response.ok) {
    // Read to the end if small rather than cancelled: cancelling closes the
    // connection, and a kept-alive one should survive a 404. Still under the
    // fetch timeout, which is cleared only after.
    await drainSmallBody(response);
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    return {
      ...emptyResultBase(response.status, fetchedAt),
      error: `Source returned HTTP ${response.status}`,
    };
  }

  let buf;
  try {
    buf = await readBodyWithLimit(response, pdf ? MAX_PDF_BYTES : MAX_HTML_BYTES);
    // Reported to src/metrics.js. Heap growth that tracks bytes read rather
    // than requests served is a different bug from one that tracks either.
    bytes = buf.byteLength;
  } catch (e) {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    if (e.code === 'TOO_LARGE') {
      return {
        ...emptyResultBase(response.status, fetchedAt),
        error: `Source content exceeds the ${pdf ? 'PDF' : 'HTML'} size limit`,
      };
    }
    return {
      networkError: true,
      error: e.message || 'Failed reading response body',
      errorCode: networkErrorCode(e),
    };
  }
  try {
    if (pdf) {
      let extracted;
      try {
        extracted = await extractPdf(buf, pageParam, { signal: controller.signal });
      } catch (e) {
        if (e instanceof InvalidPageError) {
          return {
            invalidPage: true,
            error: e.message,
            status: response.status,
            totalPages: e.totalPages,
            fetchedAt,
            bytes,
          };
        }
        // Corrupt/unparseable PDF: we got a response, just nothing usable.
        return { ...emptyResultBase(response.status, fetchedAt), error: NO_CONTENT_ERROR, bytes };
      }

      if (extracted.content.length < MIN_CONTENT_CHARS) {
        return { ...emptyResultBase(response.status, fetchedAt), error: NO_CONTENT_ERROR, bytes };
      }

      return {
        content: extracted.content,
        error: null,
        status: response.status,
        pdf: true,
        totalPages: extracted.totalPages,
        page: extracted.page,
        truncated: extracted.truncated,
        fetchedAt,
        bytes,
      };
    }

    // Not buf.toString('utf8'): a Windows-1251 or KOI8-R page decoded as
    // UTF-8 is a wall of U+FFFD that still clears MIN_CONTENT_CHARS. See
    // src/charset.js.
    const { text: html } = decodeHtml(buf, contentType);
    const extracted = extractHtml(html, targetUrl);

    // bodyChars, not content.length: content carries a Title/Published/By
    // header, and a login wall with a long headline and byline would otherwise
    // clear this floor on metadata alone and be reported as usable content.
    if (extracted.bodyChars < MIN_CONTENT_CHARS) {
      return {
        ...emptyResultBase(response.status, fetchedAt),
        error: NO_CONTENT_ERROR,
        bytes,
      };
    }

    return {
      content: extracted.content,
      error: null,
      status: response.status,
      pdf: false,
      totalPages: null,
      page: null,
      truncated: extracted.truncated,
      fetchedAt,
      bytes,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

module.exports = { fetchAndExtract, isPdf };
