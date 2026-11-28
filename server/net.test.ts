import './test/setup.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig } from './config.ts';
import { fetchPage, retryAfterMs } from './net.ts';

loadConfig(0);

test('fetchPage retries when the body stalls past the timeout', async () => {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'text/html' });
    if (hits === 1) {
      res.write('<html>'); // headers and a first chunk arrive, then the rest never does
      return;
    }
    res.end('<html>ok</html>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const page = await fetchPage(url, { timeoutMs: 300, retries: 2 });
    assert.equal(page.text, '<html>ok</html>');
    assert.equal(page.status, 200);
    assert.equal(hits, 2);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('retryAfterMs reads seconds or a date, with 10 s when the header is missing or wrong', () => {
  const at = Date.parse('2026-11-28T12:00:00Z');
  assert.equal(retryAfterMs('9', at), 9000);
  assert.equal(retryAfterMs(' 10 ', at), 10_000);
  assert.equal(retryAfterMs('Sat, 28 Nov 2026 12:00:30 GMT', at), 30_000);
  assert.equal(retryAfterMs(null, at), 10_000);
  assert.equal(retryAfterMs('soon', at), 10_000);
  assert.equal(retryAfterMs('0', at), 1000);
  assert.equal(retryAfterMs('86400', at), 120_000);
});

test('a 429 pauses every request to that host for its Retry-After, then the same page is read again', async () => {
  const hits: { at: number; path: string }[] = [];
  const server = http.createServer((req, res) => {
    hits.push({ at: Date.now(), path: req.url! });
    if (hits.length === 1) {
      res.writeHead(429, { 'retry-after': '1', 'content-type': 'text/html' });
      res.end('<html>slow down</html>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html>${req.url}</html>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // No retries left for errors: waiting out a 429 must not use one up.
    const first = fetchPage(`${base}/a`, { retries: 0 });
    while (hits.length < 1) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    // Asked while the host is paused: it waits too instead of adding to the load.
    const second = fetchPage(`${base}/b`, { retries: 0 });
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.text, '<html>/a</html>');
    assert.equal(b.text, '<html>/b</html>');
    assert.deepEqual(hits.map((h) => h.path).sort(), ['/a', '/a', '/b']);
    for (const h of hits.slice(1)) assert.ok(h.at - hits[0].at >= 900, `${h.path} was asked ${h.at - hits[0].at} ms after the 429`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
