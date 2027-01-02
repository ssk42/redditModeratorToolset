// Optional browser gate for a freshly compiled, intentionally unconfigured
// Flutter build. Never use the live Reddit site, credentials or an existing
// browser profile. The default relay E2E suite remains separate.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
};

async function serveFixture(webRoot) {
  // The build directory is freshly generated and is never exposed publicly.
  const directory = await realpath(webRoot);
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end();
        return;
      }
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      const file = await realpath(
        resolve(directory, '.' + (pathname === '/' ? '/index.html' : pathname)),
      );
      if (!file.startsWith(directory + sep) || !(await stat(file)).isFile()) {
        throw new Error('not a fixture file');
      }
      const bytes = await readFile(file);
      res.writeHead(200, {
        'Content-Type': mimeTypes[extname(file)] ?? 'application/octet-stream',
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : bytes);
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, origin: 'http://127.0.0.1:' + server.address().port };
}

async function verifyWeb(webRoot) {
  const { server, origin } = await serveFixture(webRoot);
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
        : {}),
    });
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      serviceWorkers: 'block',
    });
    const externalOrigins = [];
    const pageErrors = [];
    const responses = [];
    // Abort every non-loopback request before transmission. Flutter's optional
    // font fallback may attempt fonts.gstatic.com; that is also blocked, not
    // an entitlement for the fixture to use external services.
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith(origin + '/') || url.startsWith('data:') || url.startsWith('blob:')) {
        return route.continue();
      }
      externalOrigins.push(new URL(url).origin);
      return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', () => pageErrors.push('uncaught page error'));
    page.on('response', (r) => responses.push([new URL(r.url()).pathname, r.status()]));
    await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.locator('flutter-view').waitFor({ state: 'attached', timeout: 30_000 });
    const placeholder = page.locator('flt-semantics-placeholder');
    if (await placeholder.count()) {
      try {
        await placeholder.click({ force: true, timeout: 5_000 });
      } catch {
        await placeholder.evaluate((element) => element.click());
      }
    }
    const button = page.getByRole('button', { name: 'Sign In with Reddit' });
    await button.waitFor({ state: 'visible', timeout: 15_000 });
    await page.waitForURL('**/#/auth');
    await button.click();
    // Flutter can announce the same Snackbar twice (live region and semantic
    // text). One visible occurrence proves the local configuration warning.
    await page
      .getByText('This build needs a configured Reddit client ID and redirect URI.', {
        exact: true,
      })
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 });

    // A signed-out deep link to either core workflow must not imply an empty
    // queue or inbox. No source request is initiated by this test.
    for (const route of ['/modqueue', '/modmail']) {
      await page.goto(origin + '/#' + route);
      await page.waitForURL('**/#/auth');
      await button.waitFor({ state: 'visible' });
      assert.equal(await page.getByText('No items returned', { exact: true }).count(), 0);
      assert.equal(await page.getByText('No conversations returned', { exact: true }).count(), 0);
    }
    assert.equal(context.pages().length, 1, 'no authorization popup');
    assert.ok(page.url().startsWith(origin));
    assert.deepEqual(pageErrors, []);
    assert.ok(
      externalOrigins.every((x) => x === 'https://fonts.gstatic.com'),
      'unexpected outbound attempt was blocked',
    );
    assert.ok(responses.some(([p, s]) => p === '/main.dart.js' && s === 200));
    assert.ok(
      responses.some(([p, s]) => p.includes('/canvaskit') && p.endsWith('.wasm') && s === 200),
    );
    console.log(
      'PASS: release JS and local CanvasKit loaded; signed-out queue/mail deep links redirected to auth.',
    );
    console.log(
      'PASS: placeholder sign-in produced configuration warning; no OAuth popup, Reddit request or JS page error.',
    );
    console.log('Optional external font requests blocked:', externalOrigins.length);
    await context.close();
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      server.closeAllConnections();
      await new Promise((resolveClose) => server.close(resolveClose));
    }
  }
}

const fixture = await mkdtemp(join(tmpdir(), 'reddit-flutter-web-fixture-'));
try {
  const output = join(fixture, 'web');
  // Rebuild deliberately in a fresh isolated output directory. Do not click
  // sign-in in a previously built app that may contain an actual client ID.
  execFileSync(
    process.env.FLUTTER_BIN || 'flutter',
    [
      '--no-version-check',
      'build',
      'web',
      '--release',
      '--no-pub',
      '--no-web-resources-cdn',
      '--dart-define=REDDIT_CLIENT_ID=CHANGE_ME_CLIENT_ID',
      '--dart-define=REDDIT_REDIRECT_URI=com.example.app:/',
      '--dart-define=USE_RELAY=false',
      '--output',
      output,
    ],
    {
      cwd: root,
      stdio: 'inherit',
      timeout: 300_000,
      env: { ...process.env, CI: 'true', FLUTTER_SUPPRESS_ANALYTICS: 'true' },
    },
  );
  await verifyWeb(output);
} finally {
  await rm(fixture, { recursive: true, force: true });
}
