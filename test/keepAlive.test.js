'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { drainSmallBody, keptAliveHost, KEEP_ALIVE_HOSTS } = require('../src/keepAlive');
const { createSafeFetch, BLOCKED_ADDRESS_CODE } = require('../src/safeFetch');
const { networkErrorCode } = require('../src/networkError');

// A local server that counts the connections opened to it. `handler` may end
// the response or destroy the socket.
async function countingServer(handler) {
  let connections = 0;
  const server = http.createServer(handler);
  // Node's server closes idle connections after 5s by default; the server
  // side decides that, and web.archive.org's is longer.
  server.keepAliveTimeout = 60 * 1000;
  server.on('connection', () => { connections += 1; });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    connections: () => connections,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

const page = (req, res) => {
  if (req.url.startsWith('/missing')) {
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end('<p>not found</p>'.repeat(50));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(`page ${req.url}`);
};

// The test server is on loopback, which the real guard refuses; these tests
// switch the guard off the way ALLOW_PRIVATE_ADDRESSES does, and keep
// 127.0.0.1 alive in place of web.archive.org.
const loopbackFetch = () =>
  createSafeFetch({ guard: { isBlocked: () => false }, keepAliveHosts: ['127.0.0.1'] });

test('web.archive.org is the kept-alive host, matched by hostname only', () => {
  assert.deepEqual(KEEP_ALIVE_HOSTS, ['web.archive.org']);
  assert.equal(keptAliveHost('https://web.archive.org/web/2020id_/https://x.example/'), 'web.archive.org');
  assert.equal(keptAliveHost('https://WEB.ARCHIVE.ORG:443/'), 'web.archive.org');
  assert.equal(keptAliveHost('https://archive.org/wayback/available?url=x'), null);
  assert.equal(keptAliveHost('https://x.example/?u=web.archive.org'), null);
  assert.equal(keptAliveHost('not a url'), null);
});

test('requests to a kept-alive host share one connection, through error responses too', async (t) => {
  const server = await countingServer(page);
  const safeFetch = loopbackFetch();
  t.after(async () => { await safeFetch.close(); await server.close(); });

  for (let i = 0; i < 4; i += 1) {
    const ok = await safeFetch(`${server.base}/page${i}`);
    assert.equal(await ok.text(), `page /page${i}`);
    const missing = await safeFetch(`${server.base}/missing${i}`);
    assert.equal(missing.status, 404);
    await drainSmallBody(missing);
  }
  assert.equal(server.connections(), 1, 'eight requests, one connection');
});

test('the kept-alive connection outlasts the 4-second default idle timeout', async (t) => {
  const server = await countingServer(page);
  const safeFetch = loopbackFetch();
  t.after(async () => { await safeFetch.close(); await server.close(); });

  await (await safeFetch(`${server.base}/a`)).text();
  await new Promise((resolve) => setTimeout(resolve, 5000));
  await (await safeFetch(`${server.base}/b`)).text();
  assert.equal(server.connections(), 1);
});

test('a connection closed under us is retried once, on a new connection', async (t) => {
  let requests = 0;
  const server = await countingServer((req, res) => {
    requests += 1;
    if (requests === 1) { req.socket.destroy(); return; }
    page(req, res);
  });
  const safeFetch = loopbackFetch();
  t.after(async () => { await safeFetch.close(); await server.close(); });

  const res = await safeFetch(`${server.base}/after-reset`);
  assert.equal(await res.text(), 'page /after-reset');
  assert.equal(requests, 2);
});

test('a refused connection is not retried', async (t) => {
  const server = await countingServer(page);
  const { base } = server;
  await server.close();
  const safeFetch = loopbackFetch();
  t.after(() => safeFetch.close());

  await assert.rejects(safeFetch(`${base}/x`), (e) => {
    assert.equal(networkErrorCode(e), 'ECONNREFUSED');
    return true;
  });
});

test('the kept-alive connection refuses private addresses like every other', async (t) => {
  const server = await countingServer(page);
  // The real guard, with loopback kept alive: still refused, never connected.
  const safeFetch = createSafeFetch({ keepAliveHosts: ['127.0.0.1'] });
  t.after(async () => { await safeFetch.close(); await server.close(); });

  await assert.rejects(safeFetch(`${server.base}/x`), (e) => {
    assert.equal(networkErrorCode(e), BLOCKED_ADDRESS_CODE);
    return true;
  });
  assert.equal(server.connections(), 0);
});

test('drainSmallBody reads a small body to the end and cancels a large one', async () => {
  const small = new Response('a'.repeat(100));
  await drainSmallBody(small);
  assert.equal(small.bodyUsed, true);

  let pulled = 0;
  const big = new Response(new ReadableStream({
    pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(32 * 1024)); },
  }));
  await drainSmallBody(big, 64 * 1024);
  assert.ok(pulled <= 4, `stopped after ${pulled} chunks`);

  await drainSmallBody({}); // a stub with no body, as test/robots.test.js uses
});
