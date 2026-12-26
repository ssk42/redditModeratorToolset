import { defineConfig, devices } from '@playwright/test';
import path from 'node:path';

// Normal test runs use a fresh loopback relay. Never reuse a pre-existing
// service, a Reddit session, or an external website for this test suite.
const portText = process.env.RELAY_E2E_PORT ?? '18080';
if (!/^\d+$/.test(portText) || Number(portText) < 1024 || Number(portText) > 65535) {
  throw new Error('RELAY_E2E_PORT must be a local unprivileged port number');
}
const port = Number(portText);
const baseURL = `http://127.0.0.1:${port}`;
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;

export default defineConfig({
  testDir: './tests/local',
  timeout: 30_000,
  forbidOnly: Boolean(process.env.CI),
  use: {
    baseURL,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  webServer: {
    command: 'go run ./cmd/api',
    cwd: path.resolve(__dirname, '../relay/go'),
    env: { PORT: String(port), RELAY_BIND_HOST: '127.0.0.1' },
    url: `${baseURL}/healthz`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: executablePath ? { executablePath } : {},
      },
    },
  ],
});
