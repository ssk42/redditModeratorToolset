import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import {
  dispatchPrivatePlaytest,
  privatePlaytestListener,
} from './.build/private-playtest-http.js';
import { queuePath, mailPath, installPath, closePath } from './.build/private-playtest-menu.js';
const input = { location: 'subreddit', targetId: 't5_fixture' };
const success = { showToast: { text: 'Fixture simulation', appearance: 'neutral' } };
function handlers(overrides = {}) {
  const calls = [];
  return {
    calls,
    async menu(source, body, signal) {
      calls.push({ kind: 'menu', source, body, signal });
      return success;
    },
    async install(body, signal) {
      calls.push({ kind: 'install', body, signal });
      return 'ready';
    },
    ...overrides,
  };
}
test('exact internal HTTP routes only, no query/path dispatch or native relay API', async () => {
  const h = handlers();
  for (const path of [
    undefined,
    '/',
    '/api/modqueue',
    '/external/modmail',
    queuePath + '/',
    queuePath + '?source=mail',
    mailPath.replace('private', '%70rivate'),
  ]) {
    assert.equal((await dispatchPrivatePlaytest('POST', path, input, h)).status, 404);
  }
  for (const method of [undefined, 'GET', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']) {
    assert.equal((await dispatchPrivatePlaytest(method, queuePath, input, h)).status, 405);
  }
  assert.deepEqual(h.calls, []);
  assert.deepEqual(await dispatchPrivatePlaytest('POST', queuePath, input, h), {
    status: 200,
    body: success,
  });
  assert.deepEqual(await dispatchPrivatePlaytest('POST', mailPath, input, h), {
    status: 200,
    body: success,
  });
  assert.equal(h.calls[0].source, 'queue');
  assert.equal(h.calls[1].source, 'modmail');
});
test('form close is always no-op: no source, installation, quota or form-value access', async () => {
  const h = handlers();
  assert.deepEqual(await dispatchPrivatePlaytest('POST', closePath, { user: 'PRIVATE' }, h), {
    status: 200,
    body: {},
  });
  assert.deepEqual(h.calls, []);
});
test('install status translated and menu failures are static, not leaked exceptions', async () => {
  for (const status of ['ready', 'ignored', 'unavailable']) {
    const h = handlers({ install: async () => status });
    assert.deepEqual(await dispatchPrivatePlaytest('POST', installPath, {}, h), {
      status: status === 'unavailable' ? 503 : 200,
      body: { status },
    });
  }
  const h = handlers({
    menu: async () => {
      throw Error('PRIVATE');
    },
    install: async () => {
      throw Error('PRIVATE');
    },
  });
  assert.match(
    (await dispatchPrivatePlaytest('POST', mailPath, input, h)).body.showToast.text,
    /not verified.*incomplete/,
  );
  assert.deepEqual(await dispatchPrivatePlaytest('POST', installPath, input, h), {
    status: 503,
    body: { status: 'unavailable' },
  });
  const abort = new AbortController();
  abort.abort();
  assert.match(
    (await dispatchPrivatePlaytest('POST', queuePath, input, h, abort.signal)).body.showToast.text,
    /incomplete/,
  );
  assert.deepEqual(h.calls, []);
});
async function withServer(h, fn, deadline = 1000) {
  const server = createServer(privatePlaytestListener(h, deadline));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await fn(server.address().port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}
function send(port, path, options = {}) {
  return new Promise((resolve, reject) => {
    const method = options.method ?? 'POST';
    const data = options.data ?? JSON.stringify(input);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          'content-type': 'application/json',
          ...(options.chunked ? {} : { 'content-length': Buffer.byteLength(data) }),
          ...options.headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).length
              ? JSON.parse(Buffer.concat(chunks).toString())
              : undefined,
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (options.chunked) {
      req.write(data.slice(0, 2000));
      req.end(data.slice(2000));
    } else req.end(data);
  });
}
test('loopback HTTP: JSON, correct route, no-cache header, no mutation from close', async () => {
  const h = handlers();
  await withServer(h, async (port) => {
    for (const [path, source] of [
      [queuePath, 'queue'],
      [mailPath, 'modmail'],
    ]) {
      const r = await send(port, path, {
        headers: { 'content-type': 'application/json; charset=UTF-8' },
      });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, success);
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
      assert.equal(h.calls.at(-1).source, source);
    }
    const close = await send(port, closePath, { data: '{"action":"approve"}' });
    assert.deepEqual(close.body, {});
    assert.equal(h.calls.length, 2);
    const install = await send(port, installPath, { data: '{"type":"AppInstall"}' });
    assert.deepEqual(install.body, { status: 'ready' });
    assert.equal(h.calls.at(-1).kind, 'install');
  });
});
test('loopback HTTP rejects invalid content types, malformed/oversized JSON, non-UTF8, compressed or query input', async () => {
  const h = handlers();
  await withServer(h, async (port) => {
    for (const options of [
      { data: '{garbage' },
      { data: '' },
      { data: '{}', headers: { 'content-type': 'text/plain' } },
      { data: '{}', headers: { 'content-encoding': 'gzip' } },
      { data: Buffer.from([0x7b, 0xff, 0x7d]) },
      { data: '"' + 'x'.repeat(9000) + '"' },
      { data: '"' + 'x'.repeat(9000) + '"', chunked: true },
    ]) {
      const r = await send(port, queuePath, options);
      assert.equal(r.status, 400, JSON.stringify(options).slice(0, 50));
      assert.deepEqual(r.body, { error: 'invalid request' });
    }
    assert.equal((await send(port, queuePath + '?a=b')).status, 404);
    assert.equal((await send(port, queuePath, { method: 'GET' })).status, 405);
    assert.deepEqual(h.calls, []);
  });
});
test('timeout aborts a hanging handler and prevents a late success from leaking', async () => {
  let release, observed, done;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const completed = new Promise((resolve) => {
    done = resolve;
  });
  const h = handlers({
    async menu(_source, _body, signal) {
      observed = signal;
      await pending;
      done();
      return success;
    },
  });
  await withServer(
    h,
    async (port) => {
      const r = await send(port, mailPath);
      assert.equal(r.status, 200);
      assert.match(r.body.showToast.text, /not verified.*incomplete/);
      assert.ok(observed.aborted);
      release();
      await completed;
    },
    60,
  );
});
test('deadline also bounds incomplete body and no SDK is reached', async () => {
  const h = handlers();
  await withServer(
    h,
    async (port) => {
      const r = await new Promise((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port,
            path: queuePath,
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': 100,
            },
          },
          (res) => {
            const buffers = [];
            res.on('data', (b) => buffers.push(b));
            res.on('end', () => {
              resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(buffers)) });
              req.destroy();
            });
          },
        );
        req.on('error', reject);
        req.write('{');
        // Intentionally do not end until the local listener responds.
      });
      assert.equal(r.status, 200);
      assert.match(r.body.showToast.text, /incomplete/);
      assert.deepEqual(h.calls, []);
    },
    60,
  );
});
