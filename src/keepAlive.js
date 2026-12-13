'use strict';

// One long-lived connection to web.archive.org.
//
// web.archive.org limits how many NEW connections an address opens: about 20
// in about 40 seconds, then about a minute of refused connections (archive.org,
// 2026-12-12). Every Toolforge tool shares one outgoing address, so other
// tools spend the same 20, and the address was blocked on and off that day
// while this fetcher sent almost nothing. A connection that is already open
// does not count: archive.org suggested keeping one open and sending every
// request over it, and a test from Toolforge sent 40 requests over a single
// connection (2026-12-12, 22:00 UTC).
//
// Node's fetch already reuses connections, but closes one after 4 seconds
// idle, and on any error response whose body is not read (see
// drainSmallBody). So most snapshot fetches opened a new connection.
//
// For the hosts in KEEP_ALIVE_HOSTS, requests go through their own undici
// Agent instead: one connection, kept open a minute between requests. Every
// other host keeps Node's default behaviour.
//
// Requests queue on the one connection; the per-host rate limiter already
// lets through one request per second, and the batch client
// (citation-checker-script's service/host-pool.js) sends web.archive.org one
// at a time, at least 3 seconds apart, so there is rarely a queue.

const { Agent, fetch: undiciFetch } = require('undici');
const { networkErrorCode } = require('./networkError');

const KEEP_ALIVE_HOSTS = ['web.archive.org'];

const AGENT_OPTIONS = Object.freeze({
  connections: 1,
  pipelining: 1,
  // Used when the server sends no Keep-Alive hint; a hint can only shorten
  // it, to no more than keepAliveMaxTimeout.
  keepAliveTimeout: 60 * 1000,
  keepAliveMaxTimeout: 2 * 60 * 1000,
});

// A kept-open connection the server closed while it sat idle fails the next
// request at once. That request is retried once, on a new connection.
// Anything else (refused, timed out) is returned to the caller as before:
// retrying into a refusal is a new connection into a block.
const STALE_CONNECTION_CODES = new Set(['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE']);

function hostnameOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Returns a fetch() that sends requests for `hosts` over one kept-alive
 * connection per host, and everything else through `fallbackFetch`.
 * Exposed for tests; the module's own `fetchUpstream` uses the defaults.
 */
function createUpstreamFetch({
  hosts = KEEP_ALIVE_HOSTS,
  agentOptions = AGENT_OPTIONS,
  fallbackFetch = (...args) => fetch(...args),
} = {}) {
  const keptAlive = new Set(hosts.map((h) => h.toLowerCase()));
  let agent = null;

  async function fetchUpstream(url, init = {}) {
    if (!keptAlive.has(hostnameOf(url))) return fallbackFetch(url, init);
    agent ??= new Agent(agentOptions);
    try {
      return await undiciFetch(url, { ...init, dispatcher: agent });
    } catch (e) {
      if (init.signal?.aborted || !STALE_CONNECTION_CODES.has(networkErrorCode(e))) throw e;
      return undiciFetch(url, { ...init, dispatcher: agent });
    }
  }

  fetchUpstream.close = () => (agent ? agent.close() : Promise.resolve());
  return fetchUpstream;
}

const fetchUpstream = createUpstreamFetch();

// Reads an error response's body to the end when it is small, so the
// connection can be reused, and cancels it otherwise. Cancelling an unread
// body closes the connection, which for a kept-alive host means the next
// request opens a new one. Never throws.
async function drainSmallBody(response, maxBytes = 64 * 1024) {
  const reader = response.body && response.body.getReader ? response.body.getReader() : null;
  if (!reader) return;
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return;
      }
    }
  } catch {
    // The status is all the caller needed.
  }
}

module.exports = {
  fetchUpstream,
  createUpstreamFetch,
  drainSmallBody,
  KEEP_ALIVE_HOSTS,
  AGENT_OPTIONS,
};
