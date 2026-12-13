'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createUpstreamFetch, drainSmallBody, KEEP_ALIVE_HOSTS } = require('../src/keepAlive');

// A local server that counts the connections opened to it. `handler` may end
// the response or destroy the socket.
async function countingServer(handler) {
  let connections = 0;
  const server = http.createServer(handler);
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

test('web.archive.org is the kept-alive host', () => {
  assert.deepEqual(KEEP_ALIVE_HOSTS, ['web.archive.org']);
});

test('requests to a kept-alive host share one connection, through error responses too', async (t) => {
  const server = await countingServer(page);
  const fetchUpstream = createUpstreamFetch({ hosts: ['127.0.0.1'] });
  t.after(async () => { await fetchUpstream.close(); await server.close(); });

  for (let i = 0; i < 4; i += 1) {
    const ok = await fetchUpstream(`${server.base}/page${i}`);
    assert.equal(await ok.text(), `page /page${i}`);
    const missing = await fetchUpstream(`${server.base}/missing${i}`);
    assert.equal(missing.status, 404);
    await drainSmallBody(missing);
  }
  assert.equal(server.connections(), 1, 'eight requests, one connection');
});

test('the connection stays open across a pause between requests', async (t) => {
  const server = await countingServer(page);
  const fetchUpstream = createUpstreamFetch({ hosts: ['127.0.0.1'] });
  t.after(async () => { await fetchUpstream.close(); await server.close(); });

  await (await fetchUpstream(`${server.base}/a`)).text();
  // Longer than the 4s Node's default fetch would keep it idle would make
  // this test slow; any pause shows the same thing for this agent.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await (await fetchUpstream(`${server.base}/b`)).text();
  assert.equal(server.connections(), 1);
});

test('other hosts go through the fallback fetch', async () => {
  const seen = [];
  const fetchUpstream = createUpstreamFetch({
    fallbackFetch: async (url) => { seen.push(url); return new Response('x'); },
  });
  await fetchUpstream('https://news.example/story');
  await fetchUpstream('not a url');
  assert.deepEqual(seen, ['https://news.example/story', 'not a url']);
});

test('a connection closed under us is retried once, on a new connection', async (t) => {
  let requests = 0;
  const server = await countingServer((req, res) => {
    requests += 1;
    if (requests === 1) { req.socket.destroy(); return; }
    page(req, res);
  });
  const fetchUpstream = createUpstreamFetch({ hosts: ['127.0.0.1'] });
  t.after(async () => { await fetchUpstream.close(); await server.close(); });

  const res = await fetchUpstream(`${server.base}/after-reset`);
  assert.equal(await res.text(), 'page /after-reset');
  assert.equal(requests, 2);
});

test('a refused connection is not retried', async (t) => {
  const server = await countingServer(page);
  const { base } = server;
  await server.close();
  const fetchUpstream = createUpstreamFetch({ hosts: ['127.0.0.1'] });
  t.after(() => fetchUpstream.close());

  await assert.rejects(fetchUpstream(`${base}/x`), (e) => {
    let code = null;
    for (let c = e; c && !code; c = c.cause) code = c.code ?? null;
    assert.equal(code, 'ECONNREFUSED');
    return true;
  });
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
});
