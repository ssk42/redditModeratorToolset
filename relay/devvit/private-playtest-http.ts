// HTTP boundary for the two internal Reddit menus and explicit install hook.
// Do not expose this listener to untrusted direct traffic: server context must
// be supplied exclusively by the Devvit runtime's authenticated proxy.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  queuePath,
  mailPath,
  installPath,
  closePath,
  type privatePlaytestHandlers,
} from './private-playtest-menu.js';

type Handlers = ReturnType<typeof privatePlaytestHandlers>;
type Reply = Readonly<{ status: number; body: object }>;
const maxBodyBytes = 8192;
const menuUnavailable = {
  showToast: {
    text: 'Private fixture not verified. Data may be incomplete; try later.',
    appearance: 'neutral',
  },
};
const routeUnavailable = (path: string): Reply =>
  path === installPath
    ? { status: 503, body: { status: 'unavailable' } }
    : { status: 200, body: menuUnavailable };
const badRequest: Reply = { status: 400, body: { error: 'invalid request' } };

export async function dispatchPrivatePlaytest(
  method: string | undefined,
  path: string | undefined,
  body: unknown,
  handlers: Handlers,
  signal?: AbortSignal,
): Promise<Reply> {
  if (path !== queuePath && path !== mailPath && path !== installPath && path !== closePath)
    return { status: 404, body: { error: 'not found' } };
  if (method !== 'POST') return { status: 405, body: { error: 'method not allowed' } };
  if (signal?.aborted) return routeUnavailable(path);
  try {
    // The only form submits Close/Dismiss. Never inspect its values or call a
    // dependency; it is a no-op even if the submit body was forged.
    if (path === closePath) return { status: 200, body: {} };
    if (path === installPath) {
      const status = await handlers.install(body, signal);
      if (signal?.aborted || status === 'unavailable') return routeUnavailable(path);
      return { status: 200, body: { status } };
    }
    const status = await handlers.menu(path === queuePath ? 'queue' : 'modmail', body, signal);
    return signal?.aborted ? routeUnavailable(path) : { status: 200, body: status };
  } catch {
    return routeUnavailable(path);
  }
}

function jsonType(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(value)
  );
}
function parseLength(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d{1,8}$/.test(value)) return -1;
  return Number(value);
}
const utf8 = new TextDecoder('utf-8', { fatal: true });
async function readJson(req: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  const size = parseLength(req.headers['content-length']);
  if (
    !jsonType(req.headers['content-type']) ||
    (size !== undefined && (size < 0 || size > maxBodyBytes)) ||
    req.headers['content-encoding'] !== undefined
  )
    throw new Error('invalid request');
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks: Buffer[] = [];
    let finished = false;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('aborted', fail);
      req.removeListener('error', fail);
      signal.removeEventListener('abort', fail);
    };
    function fail() {
      if (finished) return;
      finished = true;
      cleanup();
      chunks.length = 0;
      // Drain without retaining bytes so an oversized chunked request can
      // receive a bounded JSON error rather than destroying the response.
      req.resume();
      reject(new Error('invalid request'));
    }
    function onData(chunk: unknown) {
      if (signal.aborted || !Buffer.isBuffer(chunk)) {
        fail();
        return;
      }
      bytes += chunk.length;
      if (bytes > maxBodyBytes) {
        fail();
        return;
      }
      chunks.push(chunk);
    }
    function onEnd() {
      if (finished) return;
      if (signal.aborted || (size !== undefined && bytes !== size)) {
        fail();
        return;
      }
      try {
        const parsed: unknown = JSON.parse(utf8.decode(Buffer.concat(chunks, bytes)));
        finished = true;
        cleanup();
        chunks.length = 0;
        resolve(parsed);
      } catch {
        fail();
      }
    }
    if (signal.aborted || req.destroyed) {
      fail();
      return;
    }
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('aborted', fail);
    req.once('error', fail);
    signal.addEventListener('abort', fail, { once: true });
  });
}

function send(res: ServerResponse, reply: Reply) {
  if (res.destroyed || res.headersSent) return;
  const json = JSON.stringify(reply.body);
  res.writeHead(reply.status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(reply.status === 405 ? { Allow: 'POST' } : {}),
  });
  res.end(json);
}

export function privatePlaytestListener(handlers: Handlers, deadlineMs = 8_000) {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 15_000)
    throw new Error('invalid playtest request deadline');
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method,
      path = req.url;
    if (path !== queuePath && path !== mailPath && path !== installPath && path !== closePath) {
      send(res, { status: 404, body: { error: 'not found' } });
      req.resume();
      return;
    }
    if (method !== 'POST') {
      send(res, { status: 405, body: { error: 'method not allowed' } });
      req.resume();
      return;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once('aborted', abort);
    req.on('error', abort);
    res.once('close', abort);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<Reply>((resolve) => {
      timer = setTimeout(() => {
        abort();
        resolve(routeUnavailable(path));
      }, deadlineMs);
      timer.unref();
    });
    const process = async (): Promise<Reply> => {
      let body: unknown;
      try {
        body = await readJson(req, controller.signal);
      } catch {
        return controller.signal.aborted ? routeUnavailable(path) : badRequest;
      }
      return dispatchPrivatePlaytest(method, path, body, handlers, controller.signal);
    };
    try {
      send(res, await Promise.race([timeout, process()]));
    } finally {
      if (timer) clearTimeout(timer);
      req.removeListener('aborted', abort);
      if (req.complete || req.destroyed) req.removeListener('error', abort);
      res.removeListener('close', abort);
      // Never allow a hung or late SDK read to proceed to another operation.
      abort();
      if (!req.complete && !req.destroyed) req.resume();
    }
  };
}
