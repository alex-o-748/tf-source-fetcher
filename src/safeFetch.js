'use strict';

// Outbound fetch that refuses to connect to private, loopback, link-local and
// other non-public addresses.
//
// Why: this service fetches any http(s) URL anyone hands it and returns what
// it read. Without this, `?fetch=http://<internal host>/` — or a public URL
// that redirects there — turns it into a window onto Toolforge's internal
// network: the shared Redis, the Kubernetes API, the cloud metadata service,
// other tools' internal ports. That is server-side request forgery (SSRF).
//
// How: the check sits in the connection layer, on the address the socket is
// actually about to connect to, not on the URL. That is what makes it hold:
//   - every redirect hop opens its own connection, so every hop is checked
//     (checking only the first URL would let any public redirector through);
//   - the address checked is the address connected to, so a hostname whose
//     DNS answer changes between a check and the fetch (DNS rebinding) can't
//     slip an internal address past it;
//   - a hostname that resolves to a mix of public and private addresses is
//     connected only to the public ones.
// URL spellings like http://2130706433/ or http://0x7f.1/ need no special
// handling: WHATWG URL parsing normalizes them to 127.0.0.1 before we see them.

const dns = require('node:dns');
const net = require('node:net');
const { Agent, buildConnector, fetch: undiciFetch } = require('undici');
const { ALLOW_PRIVATE_ADDRESSES } = require('./config');
const {
  KEEP_ALIVE_HOSTS,
  KEEP_ALIVE_AGENT_OPTIONS,
  keptAliveHost,
  isStaleConnectionError,
} = require('./keepAlive');

const BLOCKED_ADDRESS_CODE = 'ERR_BLOCKED_ADDRESS';

// Everything that is not ordinary public unicast. Sources: the IANA IPv4 and
// IPv6 Special-Purpose Address Registries. Erring wide is cheap here: no
// citation source lives on a documentation or benchmarking range.
const BLOCKED_RANGES = [
  ['0.0.0.0', 8, 'ipv4'], // "this network"
  ['10.0.0.0', 8, 'ipv4'], // private
  ['100.64.0.0', 10, 'ipv4'], // carrier-grade NAT
  ['127.0.0.0', 8, 'ipv4'], // loopback
  ['169.254.0.0', 16, 'ipv4'], // link-local, incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12, 'ipv4'], // private (Toolforge's internal services live here)
  ['192.0.0.0', 24, 'ipv4'], // IETF protocol assignments
  ['192.0.2.0', 24, 'ipv4'], // documentation
  ['192.88.99.0', 24, 'ipv4'], // deprecated 6to4 relay
  ['192.168.0.0', 16, 'ipv4'], // private
  ['198.18.0.0', 15, 'ipv4'], // benchmarking
  ['198.51.100.0', 24, 'ipv4'], // documentation
  ['203.0.113.0', 24, 'ipv4'], // documentation
  ['224.0.0.0', 4, 'ipv4'], // multicast
  ['240.0.0.0', 4, 'ipv4'], // reserved, incl. broadcast

  ['::', 96, 'ipv6'], // unspecified, loopback, deprecated IPv4-compatible
  ['64:ff9b::', 96, 'ipv6'], // NAT64 (embeds an IPv4 address)
  ['64:ff9b:1::', 48, 'ipv6'], // local-use NAT64
  ['100::', 64, 'ipv6'], // discard
  ['2001::', 23, 'ipv6'], // IETF protocol assignments, incl. Teredo
  ['2001:db8::', 32, 'ipv6'], // documentation
  ['2002::', 16, 'ipv6'], // 6to4 (embeds an IPv4 address)
  ['fc00::', 7, 'ipv6'], // unique local
  ['fe80::', 10, 'ipv6'], // link-local
  ['fec0::', 10, 'ipv6'], // deprecated site-local
  ['ff00::', 8, 'ipv6'], // multicast
];

const blockList = new net.BlockList();
for (const [address, prefix, family] of BLOCKED_RANGES) {
  blockList.addSubnet(address, prefix, family);
}

// True if `address` (an IP literal) must not be connected to. IPv4-mapped
// IPv6 (::ffff:127.0.0.1, ::ffff:7f00:1) is matched against the IPv4 rules by
// BlockList itself. Anything that is not an IP literal is refused: this is
// only ever called with resolver output or a URL's IP host.
function isBlockedAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return blockList.check(address, 'ipv4');
  if (family === 6) return blockList.check(address, 'ipv6');
  return true;
}

function blockedAddressError(host) {
  const err = new Error(`Refusing to connect to ${host}: not a public internet address`);
  err.code = BLOCKED_ADDRESS_CODE;
  return err;
}

// A drop-in for dns.lookup (the shape net.connect calls) that drops blocked
// addresses from the answer, and fails if none are left. Always resolves with
// `all: true` underneath, so a public first answer can't hide a private one
// that the happy-eyeballs connect would go on to try.
function guardedLookup(isBlocked = isBlockedAddress, lookup = dns.lookup) {
  return function lookupPublicOnly(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    } else if (typeof options === 'number') {
      options = { family: options };
    }
    lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        callback(err);
        return;
      }
      const allowed = addresses.filter((a) => !isBlocked(a.address));
      if (allowed.length === 0) {
        callback(blockedAddressError(hostname));
        return;
      }
      if (options.all) callback(null, allowed);
      else callback(null, allowed[0].address, allowed[0].family);
    });
  };
}

// An undici Agent whose every connection goes through the check above.
// net.connect skips `lookup` entirely when the host is already an IP literal,
// so those are checked here, before connecting.
//
// `isBlocked` and `lookup` are injectable for tests only. `agentOptions` are
// passed to the Agent (the kept-alive one's pool size and idle timeouts);
// the guarded `connect` always wins over one in them.
function createGuardedAgent({ isBlocked = isBlockedAddress, lookup = dns.lookup, agentOptions = {} } = {}) {
  const connect = buildConnector({ lookup: guardedLookup(isBlocked, lookup) });
  return new Agent({
    ...agentOptions,
    connect(options, callback) {
      const host = options.hostname?.startsWith('[') ? options.hostname.slice(1, -1) : options.hostname;
      if (net.isIP(host) && isBlocked(host)) {
        callback(blockedAddressError(host), null);
        return;
      }
      connect(options, callback);
    },
  });
}

// ALLOW_PRIVATE_ADDRESSES exists for the end-to-end tests, whose stand-in
// publisher runs on 127.0.0.1. It still goes through the same connector, so
// those tests exercise the real code path with the check switched off.
const DEFAULT_GUARD = ALLOW_PRIVATE_ADDRESSES ? { isBlocked: () => false } : {};

/**
 * Returns a fetch with the same contract as the global one, through guarded
 * Agents: one shared Agent for most hosts, and one per kept-alive host
 * (src/keepAlive.js), which holds a single connection open between requests
 * and retries once if the server closed it while idle. Both kinds refuse
 * non-public addresses alike.
 *
 * `guard` is createGuardedAgent's isBlocked/lookup; both options are for
 * tests. The returned fetch has close(), which closes every Agent it made.
 */
function createSafeFetch({ guard = DEFAULT_GUARD, keepAliveHosts = KEEP_ALIVE_HOSTS } = {}) {
  const defaultAgent = createGuardedAgent(guard);
  const keepAliveAgents = new Map(); // hostname -> Agent, made on first use

  function agentFor(url) {
    const host = keptAliveHost(url, keepAliveHosts);
    if (!host) return defaultAgent;
    let agent = keepAliveAgents.get(host);
    if (!agent) {
      agent = createGuardedAgent({ ...guard, agentOptions: KEEP_ALIVE_AGENT_OPTIONS });
      keepAliveAgents.set(host, agent);
    }
    return agent;
  }

  // undici's own fetch rather than Node's global one, so the Agent and the
  // fetch that uses it come from the same undici — Node's bundled copy is a
  // different version.
  async function safeFetch(url, init = {}) {
    const dispatcher = agentFor(url);
    const send = () => undiciFetch(url, { dispatcher, ...init });
    if (dispatcher === defaultAgent) return send();
    try {
      return await send();
    } catch (e) {
      if (init.signal?.aborted || !isStaleConnectionError(e)) throw e;
      return send();
    }
  }

  safeFetch.close = () => Promise.all([defaultAgent, ...keepAliveAgents.values()].map((a) => a.close()));
  return safeFetch;
}

const safeFetch = createSafeFetch();

module.exports = {
  safeFetch,
  createSafeFetch,
  isBlockedAddress,
  guardedLookup,
  createGuardedAgent,
  BLOCKED_ADDRESS_CODE,
};
