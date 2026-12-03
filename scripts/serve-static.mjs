#!/usr/bin/env node
/**
 * Minimal static file server for the exported web admin (`apps/web/out`).
 *
 * `next start` cannot serve an `output: 'export'` build, so both CI e2e and
 * local runs serve the exported directory with this zero-dependency server.
 * It implements just enough of the HTTP semantics the admin needs:
 *
 * - `trailingSlash: true` output → `/login` resolves to `login/index.html`
 * - unknown paths fall back to `404.html`
 * - path traversal (`..`, encoded) is rejected
 *
 * Usage: node scripts/serve-static.mjs [dir] [--port 3000]
 */

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

const argv = process.argv.slice(2);
let root = 'out';
let port = Number(process.env.PORT ?? 3000);

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--port' || arg === '-p') {
    port = Number(argv[i + 1]);
    i += 1;
  } else if (arg.startsWith('--port=')) {
    port = Number(arg.slice('--port='.length));
  } else if (!arg.startsWith('-')) {
    root = arg;
  }
}

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`serve-static: invalid port "${port}"`);
  process.exit(1);
}

const ROOT = resolve(root);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

async function readIfFile(filePath) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return null;
    return await readFile(filePath);
  } catch {
    return null;
  }
}

/** Resolve a URL path to a file inside ROOT, or null when it escapes. */
function safePath(urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0].split('#')[0]);
  const candidate = resolve(join(ROOT, normalize(decoded)));
  if (candidate !== ROOT && !candidate.startsWith(ROOT + sep)) return null;
  return candidate;
}

const server = createServer(async (req, res) => {
  const urlPath = req.url ?? '/';
  const target = safePath(urlPath);
  if (target === null) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('forbidden');
    return;
  }

  let body = await readIfFile(target);
  let filePath = target;
  if (body === null) {
    // Directory → index.html (also covers the trailing-slash-less form).
    body = await readIfFile(join(target, 'index.html'));
    filePath = join(target, 'index.html');
  }
  if (body === null) {
    body = await readIfFile(join(ROOT, '404.html'));
    filePath = join(ROOT, '404.html');
    if (body === null) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    res.writeHead(404, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.byteLength,
      ...SECURITY_HEADERS,
    });
    res.end(req.method === 'HEAD' ? '' : body);
    return;
  }

  res.writeHead(200, {
    'Content-Type': MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': body.byteLength,
    ...SECURITY_HEADERS,
  });
  res.end(req.method === 'HEAD' ? '' : body);
});

server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  const actual = typeof address === 'object' && address !== null ? address.port : port;
  console.log(`serve-static: ${ROOT} on http://127.0.0.1:${actual}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}