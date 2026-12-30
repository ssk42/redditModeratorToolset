// The official pinned Devvit test harness installs synthetic in-memory
// capabilities (HTTP blocked by default). No Reddit account or live app.
import { createDevvitTest } from '@devvit/test/server/vitest';
import { context, reddit, redis } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import { DevvitCAS } from './.build/redis-store.js';
import { WakeCoordinator, wakeKey } from './.build/wake-state.js';
import { inspectInstalledSource } from './.build/snapshot.js';
import { routeTrigger } from './.build/trigger-router.js';

const test = createDevvitTest({ subredditId: 't5_fixture', subredditName: 'Fixture' });
const policy = { minimumIntervalMs: 10, initialBackoffMs: 20, maxBackoffMs: 80, leaseMs: 100 };
const e = {
  installationKey: 'offline-installation',
  subredditId: 't5_fixture',
  source: 'queue',
  epoch: 'offline-epoch',
};
const i = {
  installationKey: e.installationKey,
  subredditId: e.subredditId,
  subredditName: 'Fixture',
};
const b = { pageSize: 2, maxPages: 3, maxItems: 5 };
const budget = () => ({
  operations: [],
  async reserve(op) {
    this.operations.push(op);
    return true;
  },
});
function plugin(config, suffix, implementation) {
  const original = config.use.bind(config);
  vi.spyOn(config, 'use').mockImplementation((definition) =>
    definition.fullName.endsWith(suffix) ? implementation : original(definition),
  );
}
const post = (id, sub = 't5_fixture') => ({
  kind: 't3',
  data: {
    id,
    title: 'Private synthetic title',
    createdUtc: 1,
    author: 'fixtureAuthor',
    subreddit: 'Fixture',
    subredditId: sub,
    url: 'https://example.invalid/',
    permalink: '/r/Fixture/comments/' + id,
    userReports: [],
    modReports: [],
    selftext: 'Private synthetic body',
  },
});
const rawPage = (children, after) => ({ data: { children, after } });
function rawMail(ids, owner = 't5_fixture') {
  return {
    conversationIds: ids,
    messages: {},
    conversations: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          id,
          owner: { id: owner, displayName: 'Fixture', type: 'subreddit' },
          authors: [],
          objIds: [],
          modActions: {},
          subject: 'Private synthetic subject',
        },
      ]),
    ),
  };
}

test('serial lifecycle uses the actual SDK Redis WATCH/MULTI/EXEC and installed context', async () => {
  const c = new WakeCoordinator(new DevvitCAS(redis, e), policy);
  expect((await c.apply(e, { type: 'enroll' }, 1)).status).toBe('enrolled');
  const claim = await c.apply(e, { type: 'claim' }, 1);
  expect(claim).toEqual({ status: 'claimed', claim: { id: 2, until: 101 } });
  const registry = {
    findInstallation: async (slug, id) => {
      expect(slug).toBe(context.appSlug);
      expect(id).toBe(context.subredditId);
      return {
        appSlug: slug,
        installationKey: e.installationKey,
        subredditId: id,
        subredditName: context.subredditName,
        enrollments: { queue: e },
      };
    },
  };
  expect(
    (
      await routeTrigger(
        context,
        { type: 'PostReport', subreddit: { id: e.subredditId }, reason: 'SECRET' },
        registry,
        c,
        2,
      )
    ).status,
  ).toBe('marked');
  expect(
    (await c.apply(e, { type: 'finish', claimId: claim.claim.id, outcome: 'committed' }, 3)).status,
  ).toBe('finished');
  const raw = await redis.get(wakeKey(e));
  expect(JSON.parse(raw)).toMatchObject({ pending: true, nextAt: 13, claim: null });
  expect(raw).not.toContain('SECRET');
  expect((await c.apply(e, { type: 'revoke' }, 4)).status).toBe('revoked');
  expect((await c.apply(e, { type: 'hint' }, 5)).status).toBe('inactive');
});
test('reject actual SDK global Redis and any unrelated key', async () => {
  expect(() => new DevvitCAS(redis.global, e)).toThrow('installation Redis required');
  const store = new DevvitCAS(redis, e);
  await expect(store.read('unrelated')).rejects.toThrow('invalid relay storage scope');
  await expect(store.read(wakeKey({ ...e, subredditId: 't5_other' }))).rejects.toThrow(
    'invalid relay storage scope',
  );
  await expect(store.read(wakeKey({ ...e, installationKey: 'other' }))).rejects.toThrow(
    'invalid relay storage scope',
  );
});
test('actual SDK test harness lacks moderation capability: sanitize and do not fall back', async () => {
  const r = await inspectInstalledSource('queue', i, reddit, budget(), b);
  expect(r).toEqual({
    source: 'queue',
    status: 'incomplete',
    complete: false,
    cause: 'sdk-error',
    pages: 1,
    observedCount: 0,
  });
});
test('actual SDK queue page-limit and cursor transformations with synthetic moderation RPC', async ({
  config,
}) => {
  const calls = [];
  plugin(config, '.Moderation', {
    AboutLocation: async (request) => {
      calls.push(request);
      return calls.length === 1 ? rawPage([post('one')], 't3_one') : rawPage([post('two')]);
    },
  });
  const rate = budget();
  const r = await inspectInstalledSource('queue', i, reddit, rate, b);
  expect(r).toEqual({
    source: 'queue',
    status: 'advertised-exhausted',
    complete: false,
    pages: 2,
    observedCount: 2,
    items: [
      { id: 't3_one', reportReasons: [] },
      { id: 't3_two', reportReasons: [] },
    ],
  });
  expect(
    calls.map(({ limit, after, subreddit, location }) => ({ limit, after, subreddit, location })),
  ).toEqual([
    { limit: 2, after: undefined, subreddit: 'Fixture', location: 'modqueue' },
    { limit: 2, after: 't3_one', subreddit: 'Fixture', location: 'modqueue' },
  ]);
  expect(rate.operations).toEqual(['community', 'queue-page', 'queue-page']);
});
test('SDK parser can silently omit malformed children, so apparent exhaustion must stay diagnostic', async ({
  config,
}) => {
  plugin(config, '.Moderation', {
    AboutLocation: async () =>
      rawPage([post('valid'), { kind: 't3', data: { id: 'missingfields' } }]),
  });
  const r = await inspectInstalledSource('queue', i, reddit, budget(), b);
  expect(r).toMatchObject({ status: 'advertised-exhausted', complete: false, observedCount: 1 });
  expect(r.items.map((x) => x.id)).toEqual(['t3_valid']);
});
test('SDK filtered empty nonterminal page still advertises a cursor and cannot become empty complete', async ({
  config,
}) => {
  plugin(config, '.Moderation', {
    AboutLocation: async () => rawPage([{ kind: 't3', data: { id: 'missingfields' } }], 'continue'),
  });
  const r = await inspectInstalledSource('queue', i, reddit, budget(), b);
  expect(r).toMatchObject({ status: 'incomplete', cause: 'nonterminal', complete: false });
  expect(r).not.toHaveProperty('items');
});
test('actual SDK exposes source community ID and rejects a different row', async ({ config }) => {
  plugin(config, '.Moderation', {
    AboutLocation: async () => rawPage([post('foreign', 't5_other')]),
  });
  const r = await inspectInstalledSource('queue', i, reddit, budget(), b);
  expect(r).toMatchObject({ status: 'incomplete', cause: 'scope-mismatch', complete: false });
  expect(r).not.toHaveProperty('items');
});
test('actual SDK modmail request uses owning community and after cursor, transforms owner id', async ({
  config,
}) => {
  const calls = [];
  plugin(config, '.NewModmail', {
    GetConversations: async (request) => {
      calls.push(request);
      return calls.length === 1 ? rawMail(['conva']) : rawMail([]);
    },
  });
  const r = await inspectInstalledSource('modmail', i, reddit, budget(), b);
  expect(r).toMatchObject({
    status: 'advertised-exhausted',
    complete: false,
    observedCount: 1,
    items: [{ id: 'conva', reportReasons: [] }],
  });
  expect(calls).toEqual([
    { after: undefined, entity: 'Fixture', limit: 2, state: 'inbox', sort: 'recent' },
    { after: 'conva', entity: 'Fixture', limit: 2, state: 'inbox', sort: 'recent' },
  ]);
});
test('SDK modmail owner mismatch discards all items', async ({ config }) => {
  plugin(config, '.NewModmail', { GetConversations: async () => rawMail(['conva'], 't5_other') });
  const r = await inspectInstalledSource('modmail', i, reddit, budget(), b);
  expect(r).toMatchObject({ status: 'incomplete', cause: 'scope-mismatch', complete: false });
  expect(r).not.toHaveProperty('items');
});

import { checkModerator, diagnoseForModerator } from './.build/moderator-diagnostic.js';
function actualModeratorRow(id, permissions) {
  return { kind: 't2', data: { id, date: 1, modPermissions: permissions } };
}
const diagnosticBudget = () => ({
  operations: [],
  async reserve(op) {
    this.operations.push(op);
    return true;
  },
});
test('SDK actual targeted moderator relationship and scoped permission fields authorize the correct source', async ({
  mocks,
  userId,
  username,
}) => {
  const spy = vi
    .spyOn(mocks.reddit.subreddits.plugin, 'AboutWhere')
    .mockResolvedValue(rawPage([actualModeratorRow(userId, ['posts'])]));
  const installation = { ...i, appSlug: context.appSlug };
  expect(await checkModerator(context, installation, 'queue', reddit, diagnosticBudget())).toEqual({
    status: 'allowed',
  });
  expect(
    await checkModerator(context, installation, 'modmail', reddit, diagnosticBudget()),
  ).toEqual({ status: 'denied' });
  expect(
    spy.mock.calls.map(([req]) => ({
      where: req.where,
      user: req.user,
      subreddit: req.subreddit,
      limit: req.limit,
    })),
  ).toEqual([
    { where: 'moderators', user: username, subreddit: 'Fixture', limit: 2 },
    { where: 'moderators', user: username, subreddit: 'Fixture', limit: 2 },
  ]);
});
test('SDK actual current-user and mod list mismatch denies before source', async ({
  mocks,
  userId,
  username,
}) => {
  // Even a similarly named moderator cannot substitute a different account.
  mocks.reddit.users.addUser({ id: 't2_otherperson', name: username + 'other' });
  vi.spyOn(mocks.reddit.subreddits.plugin, 'AboutWhere').mockResolvedValue(
    rawPage([actualModeratorRow('t2_otherperson', ['all'])]),
  );
  const result = await diagnoseForModerator(
    context,
    { ...i, appSlug: context.appSlug },
    'queue',
    reddit,
    diagnosticBudget(),
    b,
  );
  expect(result).toEqual({ status: 'denied', source: 'queue', complete: false });
  expect(result).not.toHaveProperty('advertisedCount');
});
test('SDK actual app context returning queue aggregate revalidates permission on second targeted lookup', async ({
  config,
  mocks,
  userId,
}) => {
  const permission = vi
    .spyOn(mocks.reddit.subreddits.plugin, 'AboutWhere')
    .mockResolvedValue(rawPage([actualModeratorRow(userId, ['posts'])]));
  plugin(config, '.Moderation', { AboutLocation: async () => rawPage([post('one')]) });
  const result = await diagnoseForModerator(
    context,
    { ...i, appSlug: context.appSlug },
    'queue',
    reddit,
    diagnosticBudget(),
    b,
  );
  expect(result).toEqual({
    status: 'sample-count',
    source: 'queue',
    advertisedCount: 1,
    complete: false,
  });
  expect(permission).toHaveBeenCalledTimes(2);
});
test('SDK actual permission changes between read and response discard aggregate', async ({
  config,
  mocks,
  userId,
}) => {
  const permission = vi
    .spyOn(mocks.reddit.subreddits.plugin, 'AboutWhere')
    .mockResolvedValueOnce(rawPage([actualModeratorRow(userId, ['posts'])]))
    .mockResolvedValueOnce(rawPage([actualModeratorRow(userId, ['mail'])]));
  plugin(config, '.Moderation', { AboutLocation: async () => rawPage([post('one')]) });
  const result = await diagnoseForModerator(
    context,
    { ...i, appSlug: context.appSlug },
    'queue',
    reddit,
    diagnosticBudget(),
    b,
  );
  expect(result).toEqual({ status: 'denied', source: 'queue', complete: false });
  expect(permission).toHaveBeenCalledTimes(2);
});

import { InstallationBudget, budgetKey } from './.build/read-budget.js';
test('SDK actual Redis budget shared with authorization, queue and modmail diagnostics', async ({
  config,
  mocks,
  userId,
}) => {
  const store = new DevvitCAS(redis, e);
  const scope = {
    installationKey: e.installationKey,
    subredditId: e.subredditId,
    epoch: 'budget-epoch',
  };
  const budget = new InstallationBudget(
    store,
    scope,
    { capacity: 12, refillEveryMs: 60_000 },
    () => 1,
  );
  const permission = vi
    .spyOn(mocks.reddit.subreddits.plugin, 'AboutWhere')
    .mockResolvedValue(rawPage([actualModeratorRow(userId, ['all'])]));
  const installation = { ...i, appSlug: context.appSlug };
  const queueCalls = [];
  plugin(config, '.Moderation', {
    AboutLocation: async (request) => {
      queueCalls.push(request);
      return rawPage([post('one')]);
    },
  });
  expect(await budget.provision()).toBe('ready');
  const r = await diagnoseForModerator(context, installation, 'queue', reddit, budget, b);
  expect(r).toEqual({
    status: 'sample-count',
    source: 'queue',
    advertisedCount: 1,
    complete: false,
  });
  expect(permission).toHaveBeenCalledTimes(2);
  expect(queueCalls).toHaveLength(1);
  expect(JSON.parse(await redis.get(budgetKey(scope))).creditMs).toBe(0);
  // No new SDK request can begin until the shared quota replenishes.
  expect(await diagnoseForModerator(context, installation, 'modmail', reddit, budget, b)).toEqual({
    status: 'unavailable',
    source: 'modmail',
    complete: false,
  });
  expect(permission).toHaveBeenCalledTimes(2);
  expect(queueCalls).toHaveLength(1);
});

import { inspectInboundModmailMessage } from './.build/modmail-message.js';
const sampleNow = Date.parse('2026-12-30T15:00:00Z');
const sampleDate = '2026-12-30T14:59:00Z';
const replyEvent = {
  type: 'ModMail',
  messageAuthorType: 'participant_user',
  conversationType: 'sr_user',
  conversationState: 'in-progress',
  isAutoGenerated: false,
  conversationSubreddit: { id: 't5_fixture' },
  conversationId: 'existingconv',
  messageId: 'replytwo',
  createdAt: sampleDate,
};
function replyRPC(overrides = {}) {
  return {
    conversation: {
      id: replyEvent.conversationId,
      owner: { id: 't5_fixture', displayName: 'Fixture', type: 'subreddit' },
      conversationType: 'sr_user',
      state: 1,
      isInternal: false,
      isAuto: false,
      authors: [],
      modActions: {},
      objIds: [
        { id: 'first', key: 'messages' },
        { id: 'replytwo', key: 'messages' },
      ],
      lastModUpdate: '2026-12-30T14:55:00Z',
      ...overrides,
    },
    messages: {
      first: { id: 'first', date: '2026-12-30T14:50:00Z', body: 'private first' },
      replytwo: {
        id: 'replytwo',
        date: sampleDate,
        author: { isMod: false, isParticipant: true },
        isInternal: false,
        participatingAs: 'participant_user',
        body: 'private reply',
      },
    },
    modActions: {},
  };
}
test('actual SDK getConversation verifies exact inbound reply with markRead false and does not return body or IDs', async ({
  config,
}) => {
  const calls = [];
  plugin(config, '.NewModmail', {
    GetConversation: async (request) => {
      calls.push(request);
      return replyRPC();
    },
  });
  const r = await inspectInboundModmailMessage(
    i,
    replyEvent,
    reddit,
    diagnosticBudget(),
    sampleNow,
  );
  expect(r).toEqual({ status: 'verified-inbound', notificationEligible: false, complete: false });
  expect(calls).toEqual([{ conversationId: 'existingconv', markRead: false }]);
  expect(JSON.stringify(r)).not.toContain('private');
});
test('actual SDK later archived or already responded conversation ignores delayed event', async ({
  config,
}) => {
  plugin(config, '.NewModmail', { GetConversation: async () => replyRPC({ state: 2 }) });
  expect(
    await inspectInboundModmailMessage(i, replyEvent, reddit, diagnosticBudget(), sampleNow),
  ).toEqual({
    status: 'ignored',
    notificationEligible: false,
    complete: false,
  });
});
