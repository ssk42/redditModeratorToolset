// Full acceptance through the pinned official Devvit runner. RPC calls are
// fixture-only. The stock harness does not implement Moderation or NewModmail.
import { createDevvitTest } from '@devvit/test/server/vitest';
import { context, reddit, redis } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import { DevvitCAS } from './.build/redis-store.js';
import { InstallationBudget, budgetKey } from './.build/read-budget.js';
import { privatePlaytestHandlers, pilotBudgetPolicy } from './.build/private-playtest-menu.js';
import { queueTitle, queueBody, mailSubject, mailBody } from './.build/private-playtest.js';

const test = createDevvitTest({ subredditId: 't5_fixture', subredditName: 'Fixture' });
const clock = () => 10;
const fixture = () => ({
  enabled: true,
  installationKey: 'qa-install',
  epoch: 'qa-v1',
  appSlug: context.appSlug,
  subredditId: 't5_fixture',
  subredditName: 'Fixture',
  queuePostId: 't3_seed',
  mailConversationId: 'mailseed',
});
const readContext = () => ({
  appSlug: context.appSlug,
  subredditId: context.subredditId,
  subredditName: context.subredditName,
  userId: context.userId,
});
const input = { location: 'subreddit', targetId: 't5_fixture' };
const install = { type: 'AppInstall', subreddit: { id: 't5_fixture' } };
const rawPage = (children, after) => ({ data: { children, after } });
const post = (id = 'seed', extra = {}) => ({
  kind: 't3',
  data: {
    id,
    title: queueTitle,
    selftext: queueBody,
    createdUtc: 1,
    author: 'PRIVATE_AUTHOR',
    subreddit: 'Fixture',
    subredditId: 't5_fixture',
    url: 'https://example.invalid/',
    permalink: '/r/Fixture/comments/' + id,
    userReports: [],
    modReports: [],
    ...extra,
  },
});
const mod = (id, permissions) => ({
  kind: 't2',
  data: { id, date: 1, modPermissions: permissions },
});
function rpcMail(ids, owner = 't5_fixture') {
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
          subject: mailSubject,
        },
      ]),
    ),
  };
}
function rpcThread(extra = {}, extraMessage = {}) {
  return {
    conversation: {
      id: 'mailseed',
      owner: { id: 't5_fixture', displayName: 'Fixture', type: 'subreddit' },
      conversationType: 'sr_user',
      state: 0,
      isInternal: false,
      isAuto: false,
      authors: [],
      modActions: {},
      objIds: [{ id: 'messageone', key: 'messages' }],
      subject: mailSubject,
      ...extra,
    },
    messages: {
      messageone: {
        id: 'messageone',
        bodyMarkdown: mailBody,
        body: '<p>PRIVATE_BODY</p>',
        author: { isMod: false, isParticipant: true, name: 'PRIVATE_USER' },
        isInternal: false,
        participatingAs: 'participant_user',
        ...extraMessage,
      },
    },
    modActions: {},
  };
}

function installPrivate(mocks) {
  mocks.reddit.subreddits.addSubreddit({
    id: 't5_fixture',
    displayName: 'Fixture',
    subredditType: 'private',
  });
}

function seedPost(mocks, extra = {}) {
  mocks.reddit.linksAndComments.addPost({
    id: 't3_seed',
    title: queueTitle,
    selftext: queueBody,
    subredditId: 't5_fixture',
    subreddit: 'Fixture',
    ...extra,
  });
}
function setup(fx, opts = {}) {
  if (opts.private !== false) installPrivate(fx.mocks);
  seedPost(fx.mocks, opts.post);
  const permission = vi.spyOn(fx.mocks.reddit.subreddits.plugin, 'AboutWhere');
  let auth = 0;
  permission.mockImplementation(async () => {
    const perms = opts.permissions?.[auth++] ?? ['all'];
    return rawPage(perms.length ? [mod(fx.userId, perms)] : []);
  });
  const queue = vi.fn(async () => opts.queue ?? rawPage([post()]));
  let page = 0;
  const mail = vi.fn(async () => opts.mailPage ?? rpcMail(page++ === 0 ? ['mailseed'] : []));
  const detail = vi.fn(async () => opts.thread ?? rpcThread());
  const info = vi.spyOn(fx.mocks.reddit.linksAndComments.plugin, 'Info');
  const original = fx.config.use.bind(fx.config);
  vi.spyOn(fx.config, 'use').mockImplementation((definition) =>
    definition.fullName.endsWith('.Moderation')
      ? { AboutLocation: queue }
      : definition.fullName.endsWith('.NewModmail')
        ? { GetConversations: mail, GetConversation: detail }
        : original(definition),
  );
  const config = fixture();
  const store = new DevvitCAS(redis, config);
  const budget = () => new InstallationBudget(store, config, pilotBudgetPolicy, clock);
  const handlers = privatePlaytestHandlers(config, readContext, reddit, budget);
  return { config, handlers, quota: budget, permission, queue, mail, detail, info };
}
const succeeded = (r, name) => {
  expect(r.showForm).toMatchObject({
    name: 'privateFixturePreview',
    form: {
      title: name + ' fixture verified',
      description: 'Read-only synthetic preview. Listing completeness remains unknown.',
      acceptLabel: 'Close',
      cancelLabel: 'Dismiss',
      fields: [
        {
          name: 'fixtureTitle',
          disabled: true,
          defaultValue: name === 'Queue' ? queueTitle : mailSubject,
        },
        {
          name: 'fixtureBody',
          disabled: true,
          defaultValue: name === 'Queue' ? queueBody : mailBody,
        },
      ],
    },
  });
  expect(r).not.toHaveProperty('showToast');
  expect(JSON.stringify(r)).not.toMatch(/PRIVATE|t3_seed|mailseed|navigateTo/);
};
const incomplete = (r, name) => {
  expect(r).toEqual({
    showToast: {
      text: name + ' fixture not verified. Data may be incomplete; try later.',
      appearance: 'neutral',
    },
  });
  expect(JSON.stringify(r)).not.toMatch(/PRIVATE|t3_seed|mailseed|navigateTo|empty/i);
};
test('dedicated private installation: actual SDK list and detail for BOTH moderator surfaces', async (fx) => {
  const h = setup(fx);
  expect(await h.handlers.install(install)).toBe('ready');
  const initial = JSON.parse(await redis.get(budgetKey(h.config)));
  succeeded(await h.handlers.menu('queue', input), 'Queue');
  succeeded(await h.handlers.menu('modmail', input), 'Modmail');
  expect(h.permission).toHaveBeenCalledTimes(4);
  expect(
    h.queue.mock.calls.map(([req]) => ({
      subreddit: req.subreddit,
      location: req.location,
      limit: req.limit,
    })),
  ).toEqual([{ subreddit: 'Fixture', location: 'modqueue', limit: 2 }]);
  expect(h.info.mock.calls.map(([req]) => req.thingIds)).toEqual([['t3_seed']]);
  expect(h.mail.mock.calls.map(([req]) => req)).toEqual([
    { entity: 'Fixture', state: 'inbox', sort: 'recent', limit: 2, after: undefined },
    { entity: 'Fixture', state: 'inbox', sort: 'recent', limit: 2, after: 'mailseed' },
  ]);
  expect(h.detail.mock.calls.map(([req]) => req)).toEqual([
    { conversationId: 'mailseed', markRead: false },
  ]);
  const final = JSON.parse(await redis.get(budgetKey(h.config)));
  expect(initial.creditMs - final.creditMs).toBe(27 * pilotBudgetPolicy.refillEveryMs);
  expect(JSON.stringify(final)).not.toMatch(/PRIVATE|t3_seed|mailseed/);
});
test('valid menu but uninstalled budget fails closed; no source call and no automatic quota creation', async (fx) => {
  const h = setup(fx);
  incomplete(await h.handlers.menu('queue', input), 'Queue');
  incomplete(await h.handlers.menu('modmail', input), 'Modmail');
  expect(h.permission).not.toHaveBeenCalled();
  expect(h.queue).not.toHaveBeenCalled();
  expect(h.mail).not.toHaveBeenCalled();
  expect(await redis.get(budgetKey(h.config))).toBeUndefined();
});
test('public community cannot provision and cannot read a source even with a preexisting quota', async (fx) => {
  const h = setup(fx, { private: false });
  expect(await h.handlers.install(install)).toBe('ignored');
  expect(await redis.get(budgetKey(h.config))).toBeUndefined();
  // Simulate a previously private test community becoming public.
  expect(await h.quota().provision()).toBe('ready');
  incomplete(await h.handlers.menu('queue', input), 'Queue');
  incomplete(await h.handlers.menu('modmail', input), 'Modmail');
  expect(h.permission).not.toHaveBeenCalled();
  expect(h.queue).not.toHaveBeenCalled();
  expect(h.mail).not.toHaveBeenCalled();
});
test('posts-only moderator cannot reach modmail RPC but can open fixed queue item', async (fx) => {
  const h = setup(fx, { permissions: [['posts'], ['posts'], ['posts']] });
  expect(await h.handlers.install(install)).toBe('ready');
  succeeded(await h.handlers.menu('queue', input), 'Queue');
  expect((await h.handlers.menu('modmail', input)).showToast.text).toMatch(/access denied/);
  expect(h.mail).not.toHaveBeenCalled();
  expect(h.detail).not.toHaveBeenCalled();
});
test('mail-only moderator cannot reach queue RPC but can open fixed mail thread', async (fx) => {
  const h = setup(fx, { permissions: [['mail'], ['mail'], ['mail']] });
  expect(await h.handlers.install(install)).toBe('ready');
  expect((await h.handlers.menu('queue', input)).showToast.text).toMatch(/access denied/);
  succeeded(await h.handlers.menu('modmail', input), 'Modmail');
  expect(h.queue).not.toHaveBeenCalled();
  expect(h.info).not.toHaveBeenCalled();
});
test('actual SDK drops malformed queue children: empty-looking terminal is unavailable, not empty', async (fx) => {
  const h = setup(fx, { queue: rawPage([{ kind: 't3', data: { id: 'seed' } }]) });
  await h.handlers.install(install);
  incomplete(await h.handlers.menu('queue', input), 'Queue');
  expect(h.queue).toHaveBeenCalledTimes(1);
  expect(h.info).not.toHaveBeenCalled();
});
test('actual SDK drops malformed row beside a valid seed: seed may verify but never full inbox completeness', async (fx) => {
  const h = setup(fx, { queue: rawPage([post(), { kind: 't3', data: { id: 'malformed' } }]) });
  await h.handlers.install(install);
  succeeded(await h.handlers.menu('queue', input), 'Queue');
  expect(h.info).toHaveBeenCalledTimes(1);
});
test('actual SDK wrong ownership in modmail listing cannot open detail', async (fx) => {
  const h = setup(fx, { mailPage: rpcMail(['mailseed'], 't5_other') });
  await h.handlers.install(install);
  incomplete(await h.handlers.menu('modmail', input), 'Modmail');
  expect(h.detail).not.toHaveBeenCalled();
});
test('actual runtime modmail owner on detail mismatches: no successful result', async (fx) => {
  const h = setup(fx, { thread: rpcThread({ owner: { id: 't5_other', type: 'subreddit' } }) });
  await h.handlers.install(install);
  incomplete(await h.handlers.menu('modmail', input), 'Modmail');
  expect(h.detail.mock.calls.map(([req]) => req)).toEqual([
    { conversationId: 'mailseed', markRead: false },
  ]);
});
test('actual SDK silently omits referenced missing message: no success', async (fx) => {
  const thread = rpcThread({
    objIds: [
      { id: 'messageone', key: 'messages' },
      { id: 'missing', key: 'messages' },
    ],
  });
  const h = setup(fx, { thread });
  await h.handlers.install(install);
  incomplete(await h.handlers.menu('modmail', input), 'Modmail');
});
test('fresh moderator access revoked after exact detail: suppress response', async (fx) => {
  const h = setup(fx, { permissions: [['all'], ['mail']] });
  await h.handlers.install(install);
  expect((await h.handlers.menu('queue', input)).showToast.text).toMatch(/access denied/);
  expect(h.info).toHaveBeenCalledTimes(1);
  expect(h.permission).toHaveBeenCalledTimes(2);
});
test('duplicate install does not refill spent quota; revoked epoch cannot resume from menu or replay', async (fx) => {
  const h = setup(fx);
  await h.handlers.install(install);
  succeeded(await h.handlers.menu('queue', input), 'Queue');
  const spent = await redis.get(budgetKey(h.config));
  expect(await h.handlers.install(install)).toBe('ready');
  expect(await redis.get(budgetKey(h.config))).toBe(spent);
  expect(await h.quota().revoke()).toBe('revoked');
  expect(await h.handlers.install(install)).toBe('unavailable');
  incomplete(await h.handlers.menu('modmail', input), 'Modmail');
  expect(h.mail).not.toHaveBeenCalled();
});

import { createPrivatePlaytestApp } from './.build/private-playtest-app.js';
import { queuePath, mailPath, closePath, installPath } from './.build/private-playtest-menu.js';
import { request } from 'node:http';
import { once } from 'node:events';
test('real Devvit createServer middleware binds synthetic authenticated context at HTTP entry', async (fx) => {
  const h = setup(fx);
  const server = createPrivatePlaytestApp(h.config);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  async function send(path, body, headers = fx.headers) {
    const json = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: server.address().port,
          path,
          method: 'POST',
          headers: {
            ...headers,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(json),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              body: JSON.parse(Buffer.concat(chunks)),
              headers: res.headers,
            }),
          );
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(json);
    });
  }
  try {
    const provision = await send(installPath, install);
    expect(provision.body).toEqual({ status: 'ready' });
    const q = await send(queuePath, input);
    expect(q.status).toBe(200);
    succeeded(q.body, 'Queue');
    expect(q.headers['cache-control']).toBe('no-store');
    const m = await send(mailPath, input);
    succeeded(m.body, 'Modmail');
    const close = await send(closePath, { fixtureTitle: 'changed', fixtureBody: 'changed' });
    expect(close.body).toEqual({});
    expect(h.detail.mock.calls.map(([req]) => req)).toEqual([
      { conversationId: 'mailseed', markRead: false },
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

import http from 'node:http';
import { createRequire } from 'node:module';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareCandidate } from './scripts/prepare-private-playtest.mjs';
test('the exact generated CommonJS bundle opens both synthetic fixtures through authenticated SDK HTTP', async (fx) => {
  const h = setup(fx);
  const built = await prepareCandidate(h.config);
  const require = createRequire(import.meta.url);
  const original = http.createServer;
  let server;
  // The actual bundle is executed, but explicitly constrain its server to a
  // disposable loopback socket, never Devvit, a public interface, or credentials.
  const create = vi.spyOn(http, 'createServer').mockImplementation((...args) => {
    server = original(...args);
    const listen = server.listen.bind(server);
    server.listen = () => listen(0, '127.0.0.1');
    return server;
  });
  const oldMetadata = globalThis.devvit.metadataProvider;
  try {
    require(join(built.directory, 'dist/server/index.cjs'));
    expect(create).toHaveBeenCalledOnce();
    expect(server).toBeDefined();
    if (!server.listening) await once(server, 'listening');
    const send = (path, body, headers = fx.headers) =>
      new Promise((resolve, reject) => {
        const json = JSON.stringify(body);
        const req = request(
          {
            host: '127.0.0.1',
            port: server.address().port,
            path,
            method: 'POST',
            headers: {
              ...headers,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(json),
            },
          },
          (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                body: JSON.parse(Buffer.concat(chunks)),
              }),
            );
            res.on('error', reject);
          },
        );
        req.on('error', reject);
        req.end(json);
      });
    expect((await send(installPath, install)).body).toEqual({ status: 'ready' });
    succeeded((await send(queuePath, input)).body, 'Queue');
    succeeded((await send(mailPath, input)).body, 'Modmail');
    expect((await send(closePath, { fixtureTitle: 'changed' })).body).toEqual({});
    expect(h.detail.mock.calls.map(([req]) => req)).toEqual([
      { conversationId: 'mailseed', markRead: false },
    ]);
  } finally {
    globalThis.devvit.metadataProvider = oldMetadata;
    create.mockRestore();
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
    await rm(built.directory, { recursive: true, force: true });
  }
}, 20_000);
