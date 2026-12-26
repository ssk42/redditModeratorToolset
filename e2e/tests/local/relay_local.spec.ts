import { test, expect } from '@playwright/test';

test.beforeEach(async ({ context, baseURL }) => {
  if (!baseURL || new URL(baseURL).hostname !== '127.0.0.1') {
    throw new Error('Local relay tests require a loopback base URL');
  }
  const allowedOrigin = new URL(baseURL).origin;
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin !== allowedOrigin) {
      return route.abort('blockedbyclient');
    }
    return route.continue();
  });
});

test('real relay health and version endpoints are reachable', async ({ page }) => {
  const health = await page.goto('/healthz');
  expect(health?.status()).toBe(200);
  expect(await health?.json()).toEqual({ status: 'ok' });
  const version = await page.goto('/version');
  expect(version?.status()).toBe(200);
  expect(await version?.json()).toEqual({ service: 'relay-api', version: '0.1.0' });
});

for (const [method, endpoint] of [
  ['POST', '/devices/register'],
  ['POST', '/oauth/link'],
  ['GET', '/prefs'],
  ['PUT', '/prefs'],
  ['POST', '/debug/test-push'],
] as const) {
  test(`${method} ${endpoint} does not report fake success`, async ({ page }) => {
    await page.goto('/healthz');
    const result = await page.evaluate(async ({ method, endpoint }) => {
      const response = await fetch(endpoint, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer SYNTHETIC_FIXTURE_TOKEN',
        },
        ...(method === 'GET' ? {} : { body: JSON.stringify({ fixture: true }) }),
      });
      return {
        status: response.status,
        cacheControl: response.headers.get('cache-control'),
        body: await response.json(),
      };
    }, { method, endpoint });
    expect(result.status).toBe(501);
    expect(result.cacheControl).toBe('no-store');
    expect(result.body.code).toBe('not_implemented');
    expect(result.body.status).toBeUndefined();
    expect(JSON.stringify(result.body)).not.toContain('SYNTHETIC_FIXTURE_TOKEN');
  });
}

test('unsupported method returns 405 and the supported method', async ({ page }) => {
  await page.goto('/healthz');
  const response = await page.evaluate(async () => {
    const result = await fetch('/devices/register');
    return { status: result.status, allow: result.headers.get('allow'), body: await result.json() };
  });
  expect(response.status).toBe(405);
  expect(response.allow).toBe('POST');
  expect(response.body.code).toBe('method_not_allowed');
});
