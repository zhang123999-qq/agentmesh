/**
 * P0 browser E2E: two consecutive streams whose thin `message.new` beats the
 * rich `message.stream.finished`, followed by two real page reloads.
 *
 * Run: npm run test:e2e:tool-card-race -w @agentmesh/web
 *
 * The harness mounts the real store + message component; esbuild bundles it for
 * Edge, so this exercises the actual merge/cache code in a browser without
 * needing a production account or server.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = resolve(HERE, '../../src');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const bundle = await build({
  entryPoints: [resolve(HERE, 'harness.tsx')],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: ['chrome120'],
  jsx: 'automatic',
  loader: { '.tsx': 'tsx', '.ts': 'ts' },
  alias: { '@': WEB_SRC },
  define: { 'process.env.NODE_ENV': '"test"' },
  logLevel: 'silent',
});

const script = bundle.outputFiles[0]?.text;
assert(script !== undefined, 'esbuild produced no bundle');

const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>tool-card race e2e</title></head>
<body><div id="root"></div><script>${script}</script></body></html>`;

const server = createServer((request, response) => {
  if (request.url === '/' || request.url?.startsWith('/?')) {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(html);
    return;
  }
  if (request.url === '/favicon.ico') {
    response.writeHead(204);
    response.end();
    return;
  }
  response.writeHead(404);
  response.end('not found');
});

await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
const address = server.address();
assert(typeof address === 'object' && address !== null);
const base = `http://127.0.0.1:${String(address.port)}/`;

const browser = await chromium.launch({ executablePath: EDGE, headless: true });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error)));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text());
});

async function waitForCards() {
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid="message"]').length === 2 &&
      document.querySelectorAll('.tool-timeline-head').length === 2,
    undefined,
    { timeout: 10_000 },
  );
  const summaries = await page.locator('.tool-timeline-summary').allTextContents();
  assert.equal(summaries.length, 2);
  for (const summary of summaries) {
    assert.match(summary, /已完成 2 项工具调用/);
  }
}

async function expandAndVerify() {
  const heads = page.locator('.tool-timeline-head');
  assert.equal(await heads.count(), 2);
  for (let index = 0; index < 2; index += 1) {
    await heads.nth(index).click();
  }
  await page.waitForFunction(
    () => document.querySelectorAll('.tool-step').length === 4,
    undefined,
    { timeout: 5_000 },
  );
  const text = await page.locator('body').innerText();
  assert.match(text, /v22\.23\.2/);
  assert.match(text, /5 acceptance cases loaded/);
}

try {
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__e2e !== undefined);
  await page.evaluate(() => {
    window.__e2e.emitPair(1);
    window.__e2e.emitPair(2);
  });
  await waitForCards();
  await expandAndVerify();

  // Reload #1: the server's `message.history` has the rich rows.
  await page.evaluate(() => window.__e2e.setHistoryMode('full'));
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.__e2e !== undefined);
  await waitForCards();
  await expandAndVerify();

  // Reload #2: no history rows at all — only the v2 localStorage cache.
  await page.evaluate(() => window.__e2e.setHistoryMode('empty'));
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.__e2e !== undefined);
  await waitForCards();
  await expandAndVerify();

  const cache = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((item) =>
      item.startsWith('agentmesh.messages.v1:'),
    );
    if (key === undefined) return null;
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  });
  assert.equal(cache?.v, 2);
  assert.equal(cache?.messages?.length, 2);
  assert.equal(cache?.messages?.every((message) => message.toolCalls?.length === 2), true);
  assert.deepEqual(errors, []);

  console.log(
    JSON.stringify(
      {
        ok: true,
        cards: 2,
        stepsPerCard: 2,
        reloads: 2,
        cacheVersion: cache?.v,
        cacheMessages: cache?.messages?.length,
        errors,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await new Promise((resolveClose) => server.close(resolveClose));
}
