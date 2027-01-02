// This module is a candidate server adapter, not a registered application.
// Only the explicit local build script emits a server bundle. The Reddit
// platform (not HTTP headers on an exposed local server) authenticates context.
import { context, reddit, redis, createServer, getServerPort } from '@devvit/web/server';
import { DevvitCAS } from './redis-store.js';
import { InstallationBudget } from './read-budget.js';
import { privatePlaytestHandlers, pilotBudgetPolicy } from './private-playtest-menu.js';
import { privatePlaytestListener } from './private-playtest-http.js';

export function createPrivatePlaytestApp(configuration: unknown) {
  const handlers = privatePlaytestHandlers(
    configuration,
    () => ({
      appSlug: context.appSlug,
      subredditId: context.subredditId,
      subredditName: context.subredditName,
      userId: context.userId,
    }),
    reddit,
    (fixture) => new InstallationBudget(new DevvitCAS(redis, fixture), fixture, pilotBudgetPolicy),
  );
  return createServer(
    { requestTimeout: 10_000, headersTimeout: 10_000, maxHeaderSize: 16_384 },
    privatePlaytestListener(handlers),
  );
}

export function startPrivatePlaytestApp(configuration: unknown) {
  createPrivatePlaytestApp(configuration).listen(getServerPort());
}
