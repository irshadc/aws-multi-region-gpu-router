// HTTP helpers: JSON envelopes, bounded JSON bodies, relaying an upstream Exchange and static files.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as config from '../config.js';

const STATIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'static');
export const CLIENTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'clients');
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(body);
}

export const ok = (res, data, headers) => sendJson(res, 200, { data, error: null }, headers);
export const fail = (res, status, code, message, headers) => sendJson(res, status, { data: null, error: { code, message } }, headers);

// maxBytes: a test client route may allow more (an uploaded reference clip); router routes use the default.
export async function readJson(req, maxBytes = config.MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'body_too_large', `body over ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json', 'body must be valid JSON');
  }
}

function waitForDrainOrClose(res) {
  return new Promise(resolve => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });
}

// Streams an upstream response to the client with the upstream status and headers.
export async function relay(res, exchange) {
  res.on('close', () => {
    if (!res.writableFinished) exchange.cancel();
  });
  res.writeHead(exchange.status, exchange.headers());
  try {
    for await (const chunk of exchange.chunks()) {
      if (res.destroyed) break;
      if (!res.write(chunk)) await waitForDrainOrClose(res);
    }
    res.end();
  } catch {
    res.destroy(); // truncated upstream: abort so the client does not treat the body as complete
  }
}

// dir: the dashboard's static folder, or a test client's (src/clients/<name>/static).
export async function serveStatic(res, pathname, dir = STATIC_DIR) {
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(dir, relative);
  if (!file.startsWith(dir + path.sep)) return fail(res, 404, 'not_found', 'not found');
  let body;
  try {
    body = await readFile(file);
  } catch {
    return fail(res, 404, 'not_found', 'not found');
  }
  res.writeHead(200, {
    'content-type': CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}
