import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import Redis from 'ioredis';
import { RedisKeyScope, TxClientImplementation } from '@devvit/redis';
import { context, runWithContext } from '@devvit/server';
import { DevvitCAS } from './.build/redis-store.js';
import { WakeCoordinator, wakeKey } from './.build/wake-state.js';

// Opt-in local Redis only. The SDK TxClient is real; the fixture plugin maps
// its protocol methods to isolated Redis WATCH/MULTI/EXEC connections. This
// does not validate the hosted Devvit Redis plugin's transaction semantics.
const fixtureDir = process.env.RELAY_TEST_REDIS_DIR;
let connectionOptions;
const policy = { minimumIntervalMs: 10, initialBackoffMs: 20, maxBackoffMs: 80, leaseMs: 100 };
const enrollment = {
  installationKey: 'fixture-install',
  subredditId: 't5_fixture',
  source: 'queue',
  epoch: 'fixture-epoch',
};
const change = (c, type, now, e = enrollment) => c.apply(e, { type }, now);
const finish = (c, claim, now, outcome = 'committed', e = enrollment) =>
  c.apply(e, { type: 'finish', claimId: claim.id, outcome }, now);

async function verifyFixture() {
  assert.match(fixtureDir, /^\/tmp\/relay-devvit-test-[A-Za-z0-9_-]+$/);
  assert.equal(await realpath(fixtureDir), fixtureDir, 'refuse symlinked parent');
  const stat = await lstat(fixtureDir);
  assert.ok(stat.isDirectory() && (stat.mode & 0o777) === 0o700 && stat.uid === process.getuid());
  assert.equal(
    await readFile(fixtureDir + '/fixture-marker', 'utf8'),
    'relay-devvit-synthetic-only\n',
  );
  const file = fixtureDir + '/connection.json';
  const info = await lstat(file);
  assert.ok(info.isFile() && (info.mode & 0o777) === 0o600 && info.uid === process.getuid());
  const cfg = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(cfg.host, '127.0.0.1');
  assert.ok(Number.isSafeInteger(cfg.port) && cfg.port >= 1024 && cfg.port <= 65535);
  assert.match(cfg.password, /^[a-f0-9]{64}$/);
  connectionOptions = { host: cfg.host, port: cfg.port, password: cfg.password };
}
async function connection() {
  const client = new Redis({
    ...connectionOptions,
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  // Unexpected connection errors are failures, not automatic reconnects.
  client.on('error', () => {});
  await client.connect();
  return client;
}
class LocalProtocol {
  scope = RedisKeyScope.INSTALLATION;
  prefix = 'relay-test:' + randomUUID() + ':';
  active = new Set();
  keys = new Set();
  metrics = { watches: 0, execs: 0, conflicts: 0, discards: 0 };
  beforeExec;
  loseAck = false;
  constructor(root) {
    this.root = root;
  }
  async get(key) {
    const value = await this.root.get(this.prefix + key);
    return value ?? undefined;
  }
  async watch(key) {
    const conn = await connection();
    this.active.add(conn);
    this.metrics.watches++;
    const namespaced = this.prefix + key;
    this.keys.add(namespaced);
    await conn.watch(namespaced);
    let multi;
    const close = () => {
      this.active.delete(conn);
      conn.disconnect();
    };
    const plugin = {
      Multi: async () => {
        multi = conn.multi();
        return {};
      },
      Set: async (req) => {
        assert.equal(req.key, key);
        assert.equal(req.nx, false);
        assert.equal(req.xx, false);
        assert.equal(req.expiration, 0);
        multi.set(namespaced, req.value);
        return { value: '' };
      },
      Exec: async () => {
        this.metrics.execs++;
        try {
          await this.beforeExec?.();
          const results = await multi.exec();
          if (results === null) {
            this.metrics.conflicts++;
            return { response: [] };
          }
          assert.equal(results.length, 1);
          assert.equal(results[0][0], null);
          assert.equal(results[0][1], 'OK');
          if (this.loseAck) {
            this.loseAck = false;
            throw Error('fixture lost acknowledgement');
          }
          return { response: [{ str: results[0][1] }] };
        } finally {
          close();
        }
      },
      Discard: async () => {
        this.metrics.discards++;
        try {
          if (this.active.has(conn)) await conn.unwatch();
        } finally {
          close();
        }
        return {};
      },
    };
    return new TxClientImplementation(plugin, { id: randomUUID() }, context.metadata);
  }
  async close() {
    for (const conn of this.active) conn.disconnect();
    this.active.clear();
    // Delete only keys this fixture created, with a random per-instance prefix.
    if (this.keys.size) await this.root.del(...this.keys);
    this.root.disconnect();
  }
}
async function fixture(callback) {
  await verifyFixture();
  const root = await connection();
  const plugin = new LocalProtocol(root);
  const store = new DevvitCAS(plugin, enrollment);
  const c = new WakeCoordinator(store, policy);
  try {
    return await runWithContext(
      { metadata: Object.freeze({ fixture: { values: ['local-only'] } }) },
      () => {
        return callback({
          plugin,
          store,
          c,
          getState: async (e = enrollment) =>
            JSON.parse(await new DevvitCAS(plugin, e).read(wakeKey(e))),
        });
      },
    );
  } finally {
    await plugin.close();
  }
}
const skip =
  fixtureDir === undefined
    ? 'set RELAY_TEST_REDIS_DIR to a verified disposable local Redis fixture'
    : false;

test(
  'local Redis and actual SDK TxClient: one lease across concurrent WATCH claims',
  { skip },
  async () => {
    await fixture(async ({ plugin, c, getState }) => {
      assert.equal((await change(c, 'enroll', 1)).status, 'enrolled');
      const results = await Promise.all(Array.from({ length: 20 }, () => change(c, 'claim', 1)));
      const claims = results.filter((r) => r.status === 'claimed');
      assert.equal(claims.length, 1);
      assert.ok(results.every((r) => ['claimed', 'not-due', 'contended'].includes(r.status)));
      assert.equal((await getState()).claim.id, claims[0].claim.id);
      assert.equal(plugin.active.size, 0);
      assert.ok(plugin.metrics.conflicts > 0, 'exercise actual Redis WATCH abort');
    });
  },
);
test(
  'local Redis: mutation after WATCH aborts stale commit, despite identical initial read',
  { skip },
  async () => {
    await fixture(async ({ plugin, c, getState }) => {
      await change(c, 'enroll', 1);
      let unblock;
      let entered;
      const enteredPromise = new Promise((r) => {
        entered = r;
      });
      const wait = new Promise((r) => {
        unblock = r;
      });
      plugin.beforeExec = async () => {
        // Only block the first transaction; the concurrent one can finish.
        plugin.beforeExec = undefined;
        entered();
        await wait;
      };
      const first = change(c, 'claim', 1);
      await enteredPromise;
      const second = await change(c, 'claim', 1);
      unblock();
      assert.equal(second.status, 'claimed');
      assert.equal((await first).status, 'not-due');
      assert.equal((await getState()).claim.id, second.claim.id);
      assert.equal(plugin.metrics.conflicts, 1);
      assert.equal(plugin.active.size, 0);
    });
  },
);
test(
  'local Redis: hint arriving during successful claim commit remains pending',
  { skip },
  async () => {
    await fixture(async ({ plugin, c, getState }) => {
      await change(c, 'enroll', 1);
      const { claim } = await change(c, 'claim', 1);
      let entered, unblock;
      const started = new Promise((r) => {
        entered = r;
      });
      const release = new Promise((r) => {
        unblock = r;
      });
      plugin.beforeExec = async () => {
        plugin.beforeExec = undefined;
        entered();
        await release;
      };
      const completion = finish(c, claim, 2);
      await started;
      assert.equal((await change(c, 'hint', 2)).status, 'marked');
      unblock();
      assert.equal((await completion).status, 'finished');
      assert.equal((await getState()).pending, true);
      assert.equal((await getState()).claim, null);
      assert.equal(plugin.metrics.conflicts, 1);
    });
  },
);
test('local Redis: lost EXEC response does not disclose or reuse lease', { skip }, async () => {
  await fixture(async ({ plugin, c, getState }) => {
    await change(c, 'enroll', 1);
    plugin.loseAck = true;
    const result = await change(c, 'claim', 1);
    assert.deepEqual(result, { status: 'storage-uncertain' });
    assert.ok((await getState()).claim);
    assert.equal((await change(c, 'claim', 2)).status, 'not-due');
    assert.equal((await change(c, 'claim', 101)).status, 'claimed');
  });
});
test(
  'local Redis: revocation during blocked finish invalidates old claim atomically',
  { skip },
  async () => {
    await fixture(async ({ plugin, c, getState }) => {
      await change(c, 'enroll', 1);
      const { claim } = await change(c, 'claim', 1);
      let entered, unblock;
      const started = new Promise((r) => {
        entered = r;
      });
      const release = new Promise((r) => {
        unblock = r;
      });
      plugin.beforeExec = async () => {
        plugin.beforeExec = undefined;
        entered();
        await release;
      };
      const completion = finish(c, claim, 2);
      await started;
      assert.equal((await change(c, 'revoke', 2)).status, 'revoked');
      unblock();
      assert.equal((await completion).status, 'inactive');
      const s = await getState();
      assert.deepEqual([s.status, s.pending, s.claim], ['revoked', false, null]);
    });
  },
);
test(
  'local Redis: scope isolation, cooldown and stale lease through 40 competing rounds',
  { skip },
  async () => {
    await fixture(async ({ plugin, c, getState }) => {
      for (let round = 0; round < 40; round++) {
        const e = { ...enrollment, installationKey: 'fixture-' + round };
        const peer = { ...e, source: 'modmail' };
        const scoped = new WakeCoordinator(new DevvitCAS(plugin, e), policy);
        await change(scoped, 'enroll', 1, e);
        await change(scoped, 'enroll', 1, peer);
        const results = await Promise.all(
          Array.from({ length: 8 }, () => change(scoped, 'claim', 1, e)),
        );
        const winner = results.find((x) => x.status === 'claimed');
        assert.equal(results.filter((x) => x.status === 'claimed').length, 1);
        assert.equal((await getState(peer)).pending, true);
        await Promise.all([
          change(scoped, 'hint', 2, e),
          finish(scoped, winner.claim, 2, 'retry', e),
        ]);
        const s = await getState(e);
        assert.deepEqual([s.pending, s.failures, s.nextAt], [true, 1, 22]);
        assert.equal((await change(scoped, 'claim', 21, e)).status, 'not-due');
        const again = await change(scoped, 'claim', 22, e);
        assert.equal(again.status, 'claimed');
        assert.equal(
          (await finish(scoped, winner.claim, 23, 'committed', e)).status,
          'stale-claim',
        );
        await change(scoped, 'revoke', 24, e);
        assert.equal((await getState(e)).claim, null);
      }
      assert.equal(plugin.active.size, 0);
      assert.ok(plugin.metrics.conflicts > 0);
    });
  },
);

import { InstallationBudget, budgetKey } from './.build/read-budget.js';
const budgetScope = {
  installationKey: enrollment.installationKey,
  subredditId: enrollment.subredditId,
  epoch: 'b1',
};
const quota = { capacity: 4, refillEveryMs: 10 };
test(
  'local Redis: shared installation budget admits exactly four concurrent queue/modmail requests',
  { skip },
  async () => {
    await fixture(async ({ store }) => {
      const clock = () => 1;
      const budget = new InstallationBudget(store, budgetScope, quota, clock);
      assert.equal(await budget.provision(), 'ready');
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, n) =>
          new InstallationBudget(store, budgetScope, quota, clock).reserve(
            n % 2 ? 'queue-page' : 'modmail-page',
          ),
        ),
      );
      assert.equal(results.filter(Boolean).length, 4);
      assert.equal(JSON.parse(await store.read(budgetKey(budgetScope))).creditMs, 0);
    });
  },
);
test('local Redis: cooldown wins race with a stale reservation', { skip }, async () => {
  await fixture(async ({ plugin, store }) => {
    let now = 1;
    const budget = new InstallationBudget(store, budgetScope, quota, () => now);
    await budget.provision();
    let entered, unblock;
    const started = new Promise((r) => {
      entered = r;
    });
    const release = new Promise((r) => {
      unblock = r;
    });
    plugin.beforeExec = async () => {
      plugin.beforeExec = undefined;
      entered();
      await release;
    };
    const reservation = budget.reserve('queue-page');
    await started;
    assert.equal(await budget.deferUntil(100), 'ready');
    unblock();
    assert.equal(await reservation, false);
    assert.equal(plugin.metrics.conflicts, 1);
    now = 109;
    assert.equal(await budget.reserve('modmail-page'), false);
    now = 110;
    assert.equal(await budget.reserve('modmail-page'), true);
  });
});
test('local Redis: explicit revocation fences a stale quota reservation', { skip }, async () => {
  await fixture(async ({ plugin, store }) => {
    const budget = new InstallationBudget(store, budgetScope, quota, () => 1);
    await budget.provision();
    let entered, unblock;
    const started = new Promise((r) => {
      entered = r;
    });
    const release = new Promise((r) => {
      unblock = r;
    });
    plugin.beforeExec = async () => {
      plugin.beforeExec = undefined;
      entered();
      await release;
    };
    const reservation = budget.reserve('modmail-page');
    await started;
    assert.equal(await budget.revoke(), 'revoked');
    unblock();
    assert.equal(await reservation, false);
    assert.equal(JSON.parse(await store.read(budgetKey(budgetScope))).status, 'revoked');
  });
});

import { Listing } from './node_modules/@devvit/reddit/models/Listing.js';
import { privatePlaytestHandlers, pilotBudgetPolicy } from './.build/private-playtest-menu.js';
import { queueTitle, queueBody, mailSubject, mailBody } from './.build/private-playtest.js';

const privateConfig = Object.freeze({
  ...budgetScope,
  enabled: true,
  appSlug: 'fixture-app',
  subredditName: 'Fixture',
  queuePostId: 't3_seed',
  mailConversationId: 'mailseed',
});
const privateContext = Object.freeze({
  appSlug: privateConfig.appSlug,
  subredditId: privateConfig.subredditId,
  subredditName: privateConfig.subredditName,
  userId: 't2_testmod',
});
const privateMenu = { location: 'subreddit', targetId: privateConfig.subredditId };
function privateFixtureSDK() {
  const calls = [];
  let mailPage = 0;
  const user = { id: privateContext.userId, username: 'TestModerator' };
  const owner = { id: privateConfig.subredditId, type: 'subreddit' };
  return {
    calls,
    async getCurrentSubreddit() {
      calls.push('community');
      return {
        id: privateConfig.subredditId,
        name: privateConfig.subredditName,
        type: 'private',
        getModerators({ pageSize }) {
          return new Listing({
            pageSize,
            fetch: async () => ({
              children: [{ ...user, moderatorInfo: { modPermissions: ['all'] } }],
            }),
          });
        },
        getModQueue({ pageSize }) {
          return new Listing({
            pageSize,
            fetch: async () => ({
              children: [
                {
                  id: privateConfig.queuePostId,
                  subredditId: privateConfig.subredditId,
                  userReportReasons: ['SYNTHETIC_REPORT'],
                  modReports: [],
                },
              ],
            }),
          });
        },
      };
    },
    async getUserById() {
      return user;
    },
    async getPostById(id) {
      calls.push('queue-post-detail');
      return {
        id,
        subredditId: privateConfig.subredditId,
        subredditName: privateConfig.subredditName,
        title: queueTitle,
        body: queueBody,
      };
    },
    modMail: {
      async getConversations() {
        if (mailPage++ > 0) return { conversationIds: [], conversations: {} };
        return {
          conversationIds: [privateConfig.mailConversationId],
          conversations: {
            [privateConfig.mailConversationId]: { id: privateConfig.mailConversationId, owner },
          },
        };
      },
      async getConversation(options) {
        calls.push('modmail-conversation');
        assert.deepEqual(options, {
          conversationId: privateConfig.mailConversationId,
          markRead: false,
        });
        return {
          conversation: {
            id: privateConfig.mailConversationId,
            owner,
            subject: mailSubject,
            conversationType: 'sr_user',
            state: 'New',
            isAuto: false,
            isInternal: false,
            objIds: [{ id: 'messageone', key: 'messages' }],
            messages: {
              messageone: {
                id: 'messageone',
                bodyMarkdown: mailBody,
                isInternal: false,
                author: { isMod: false, isParticipant: true },
              },
            },
          },
        };
      },
    },
  };
}
test(
  'local Redis: both private acceptance previews share real CAS credit, including exact details',
  { skip },
  async () => {
    await fixture(async ({ plugin, store }) => {
      const clock = () => 1;
      const makeBudget = () => new InstallationBudget(store, budgetScope, pilotBudgetPolicy, clock);
      const sdk = privateFixtureSDK();
      const h = privatePlaytestHandlers(privateConfig, () => privateContext, sdk, makeBudget);
      assert.equal(await h.install({ type: 'AppInstall' }), 'ready');
      assert.equal(
        (await h.menu('queue', privateMenu)).showForm.form.title,
        'Queue fixture verified',
      );
      assert.equal(
        (await h.menu('modmail', privateMenu)).showForm.form.title,
        'Modmail fixture verified',
      );
      assert.deepEqual(
        sdk.calls.filter((op) => op.endsWith('detail') || op.endsWith('conversation')),
        ['queue-post-detail', 'modmail-conversation'],
      );
      const key = budgetKey(budgetScope);
      const initial = JSON.parse(await store.read(key));
      assert.equal(initial.creditMs, 5 * pilotBudgetPolicy.refillEveryMs);
      // Neither surface gets an independent quota, including the new detail op.
      const reservations = await Promise.all(
        Array.from({ length: 20 }, (_, n) =>
          makeBudget().reserve(n % 2 ? 'queue-post-detail' : 'modmail-conversation'),
        ),
      );
      assert.equal(reservations.filter(Boolean).length, 5);
      const final = await store.read(key);
      assert.equal(JSON.parse(final).creditMs, 0);
      assert.doesNotMatch(final, /t3_seed|mailseed|SYNTHETIC_REPORT|TestModerator/);
      assert.equal(plugin.active.size, 0);
    });
  },
);
test(
  'local Redis: lost acknowledgement on the new detail reservation cannot authorize a post read',
  { skip },
  async () => {
    await fixture(async ({ plugin, store }) => {
      const realBudget = new InstallationBudget(store, budgetScope, pilotBudgetPolicy, () => 1);
      const sdk = privateFixtureSDK();
      const h = privatePlaytestHandlers(
        privateConfig,
        () => privateContext,
        sdk,
        () => ({
          provision: () => realBudget.provision(),
          reserve: (op) => {
            if (op === 'queue-post-detail') plugin.loseAck = true;
            return realBudget.reserve(op);
          },
        }),
      );
      assert.equal(await h.install({ type: 'AppInstall' }), 'ready');
      const result = await h.menu('queue', privateMenu);
      assert.match(result.showToast.text, /not verified.*incomplete/);
      assert.equal(result.showForm, undefined);
      assert.ok(!sdk.calls.includes('queue-post-detail'));
      // Redis may have committed the credit decrement, but it was not an
      // authorization. No retry or fresh reservation after lost ACK.
      assert.equal(
        JSON.parse(await store.read(budgetKey(budgetScope))).creditMs,
        (32 - 8) * pilotBudgetPolicy.refillEveryMs,
      );
      assert.equal(plugin.active.size, 0);
    });
  },
);
