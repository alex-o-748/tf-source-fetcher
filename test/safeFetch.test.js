'use strict';

// The SSRF guard in src/safeFetch.js. Runs with the guard ON (this file does
// not set ALLOW_PRIVATE_ADDRESSES), against real sockets on loopback.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { fetch: undiciFetch } = require('undici');

const {
  safeFetch,
  isBlockedAddress,
  guardedLookup,
  createGuardedAgent,
  BLOCKED_ADDRESS_CODE,
} = require('../src/safeFetch');
const { fetchAndExtract } = require('../src/fetchTarget');
const { networkErrorCode, isCacheableNetworkError } = require('../src/networkError');

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));
}

function close(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

async function rejectsBlocked(promise) {
  await assert.rejects(promise, (err) => {
    assert.equal(networkErrorCode(err), BLOCKED_ADDRESS_CODE);
    return true;
  });
}

test('isBlockedAddress: public addresses pass', () => {
  for (const a of [
    '8.8.8.8',
    '1.1.1.1',
    '208.80.154.224', // en.wikipedia.org
    '185.15.56.1', // Cloud VPS public range
    '2606:4700:4700::1111',
    '2620:0:861:ed1a::1', // Wikimedia
    '::ffff:8.8.8.8',
  ]) {
    assert.equal(isBlockedAddress(a), false, a);
  }
});

test('isBlockedAddress: private, loopback, link-local and reserved are refused', () => {
  for (const a of [
    '127.0.0.1',
    '127.1.2.3',
    '0.0.0.0',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '100.64.0.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1', // IPv4-mapped, dotted
    '::ffff:7f00:1', // IPv4-mapped, hex — how URL parsing spells it
    '::ffff:a9fe:a9fe', // 169.254.169.254
    '64:ff9b::a00:1', // NAT64 of 10.0.0.1
    '2002:7f00:1::', // 6to4 of 127.0.0.1
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
  ]) {
    assert.equal(isBlockedAddress(a), true, a);
  }
});

test('isBlockedAddress: anything that is not an IP literal is refused', () => {
  assert.equal(isBlockedAddress('localhost'), true);
  assert.equal(isBlockedAddress(''), true);
});

function fakeLookup(answers) {
  return (hostname, options, cb) => {
    assert.equal(options.all, true, 'must always resolve every address');
    cb(null, answers);
  };
}

test('guardedLookup: fails when every address is private', async () => {
  const lookup = guardedLookup(undefined, fakeLookup([
    { address: '10.0.0.5', family: 4 },
    { address: 'fd00::5', family: 6 },
  ]));
  const err = await new Promise((resolve) => lookup('internal.example', {}, (e) => resolve(e)));
  assert.equal(err.code, BLOCKED_ADDRESS_CODE);
});

test('guardedLookup: keeps only the public addresses of a mixed answer', async () => {
  const answers = [
    { address: '127.0.0.1', family: 4 },
    { address: '93.184.215.14', family: 4 },
    { address: '::1', family: 6 },
  ];
  const lookup = guardedLookup(undefined, fakeLookup(answers));

  const all = await new Promise((resolve, reject) =>
    lookup('mixed.example', { all: true }, (e, a) => (e ? reject(e) : resolve(a)))
  );
  assert.deepEqual(all, [{ address: '93.184.215.14', family: 4 }]);

  const single = await new Promise((resolve, reject) =>
    lookup('mixed.example', {}, (e, address, family) => (e ? reject(e) : resolve({ address, family })))
  );
  assert.deepEqual(single, { address: '93.184.215.14', family: 4 });
});

test('safeFetch refuses loopback by IP, by IPv6 IP and by name', async (t) => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.end('internal secret');
  });
  const port = await listen(server);
  t.after(() => close(server));

  await rejectsBlocked(safeFetch(`http://127.0.0.1:${port}/`));
  await rejectsBlocked(safeFetch(`http://localhost:${port}/`));
  await rejectsBlocked(safeFetch(`http://[::1]:${port}/`));
  await rejectsBlocked(safeFetch(`http://[::ffff:127.0.0.1]:${port}/`));
  await rejectsBlocked(safeFetch(`http://2130706433:${port}/`)); // 127.0.0.1 as a decimal
  assert.equal(hits, 0, 'no request may reach the internal server');
});

test('every redirect hop is checked, not just the first URL', async (t) => {
  // Two loopback addresses stand in for "public" (127.0.0.1) and "internal"
  // (127.0.0.2): the agent under test blocks only the second.
  let internalHits = 0;
  const internal = http.createServer((req, res) => {
    internalHits += 1;
    res.end('internal secret');
  });
  const internalPort = await listen(internal, '127.0.0.2').catch(() => null);
  if (internalPort === null) {
    t.skip('127.0.0.2 is not bindable on this machine');
    return;
  }
  t.after(() => close(internal));

  const redirector = http.createServer((req, res) => {
    if (req.url === '/to-internal') {
      res.writeHead(302, { Location: `http://127.0.0.2:${internalPort}/` });
    } else if (req.url === '/to-public') {
      res.writeHead(302, { Location: '/landing' });
    } else {
      res.writeHead(200);
    }
    res.end('public');
  });
  const publicPort = await listen(redirector);
  t.after(() => close(redirector));

  const dispatcher = createGuardedAgent({ isBlocked: (a) => a === '127.0.0.2' });
  t.after(() => dispatcher.close());

  // Control: an allowed redirect is still followed.
  const ok = await undiciFetch(`http://127.0.0.1:${publicPort}/to-public`, { dispatcher });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'public');

  await rejectsBlocked(undiciFetch(`http://127.0.0.1:${publicPort}/to-internal`, { dispatcher }));
  assert.equal(internalHits, 0);
});

test('a public-looking name that resolves to a private address is refused', async (t) => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.end('internal secret');
  });
  const port = await listen(server);
  t.after(() => close(server));

  const dispatcher = createGuardedAgent({
    lookup: (hostname, options, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]),
  });
  t.after(() => dispatcher.close());

  await rejectsBlocked(undiciFetch(`http://rebind.example:${port}/`, { dispatcher }));
  assert.equal(hits, 0);
});

test('fetchAndExtract reports a blocked target clearly, and it is cacheable', async () => {
  const result = await fetchAndExtract('http://169.254.169.254/latest/meta-data/', null);
  assert.equal(result.networkError, true);
  assert.equal(result.errorCode, BLOCKED_ADDRESS_CODE);
  assert.match(result.error, /private or reserved/);
  assert.equal(isCacheableNetworkError(BLOCKED_ADDRESS_CODE), true);
});
