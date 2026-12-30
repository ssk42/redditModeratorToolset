import test from 'node:test';
import assert from 'node:assert/strict';
import { Listing } from './node_modules/@devvit/reddit/models/Listing.js';
import { checkModerator, diagnoseForModerator } from './.build/moderator-diagnostic.js';

const installation = {
  installationKey: 'fixture-install',
  appSlug: 'fixture-app',
  subredditId: 't5_fixture',
  subredditName: 'Fixture',
};
const context = {
  appSlug: installation.appSlug,
  subredditId: installation.subredditId,
  subredditName: 'fixture',
  userId: 't2_moderator',
};
const user = { id: context.userId, username: 'FixtureModerator' };
const bounds = { pageSize: 2, maxPages: 2, maxItems: 4 };
const moderator = (permissions, extra = {}) => ({
  ...user,
  moderatorInfo: { modPermissions: permissions },
  ...extra,
});
function api({
  permissions = ['all'],
  modPages,
  queuePage,
  mailPages,
  actualSub = installation,
  actualUser = user,
} = {}) {
  const calls = [];
  let modIndex = 0,
    mailIndex = 0;
  return {
    calls,
    async getCurrentSubreddit() {
      calls.push(['community']);
      return {
        id: actualSub.subredditId,
        name: actualSub.subredditName,
        getModerators(options) {
          calls.push(['getModerators', options]);
          return new Listing({
            pageSize: options.pageSize,
            fetch: async () => {
              calls.push(['moderator-page']);
              const found = modPages
                ? modPages[modIndex++]
                : { children: [moderator(permissions)] };
              if (found instanceof Error) throw found;
              assert.ok(found, 'unexpected moderator page');
              return found;
            },
          });
        },
        getModQueue(options) {
          calls.push(['getModQueue', options]);
          return new Listing({
            pageSize: options.pageSize,
            fetch: async () => {
              calls.push(['queue-page']);
              return (
                queuePage ?? {
                  children: [
                    {
                      id: 't3_privateid',
                      subredditId: installation.subredditId,
                      userReportReasons: ['PRIVATE_REPORT'],
                      modReports: [],
                    },
                  ],
                }
              );
            },
          });
        },
      };
    },
    async getUserById(id) {
      calls.push(['getUserById', id]);
      return actualUser;
    },
    modMail: {
      async getConversations(options) {
        calls.push(['modmail-page', options]);
        return mailPages?.[mailIndex++] ?? { conversationIds: [], conversations: {} };
      },
    },
  };
}
function rate(deny = () => false) {
  const calls = [];
  return {
    calls,
    async reserve(op) {
      calls.push(op);
      return !deny(op, calls.length);
    },
  };
}
const permission = (
  sdk,
  kind = 'queue',
  budget = rate(),
  ctx = context,
  i = installation,
  signal,
) => checkModerator(ctx, i, kind, sdk, budget, signal);
const diagnose = (sdk, kind = 'queue', budget = rate(), ctx = context, i = installation, signal) =>
  diagnoseForModerator(ctx, i, kind, sdk, budget, bounds, signal);

for (const [perms, queue, mail] of [
  [['all'], 'allowed', 'allowed'],
  [['posts'], 'allowed', 'denied'],
  [['mail'], 'denied', 'allowed'],
  [['wiki', 'config'], 'denied', 'denied'],
  [[], 'denied', 'denied'],
  [['posts', 'mail'], 'allowed', 'allowed'],
]) {
  test('permission matrix ' + JSON.stringify(perms), async () => {
    assert.equal((await permission(api({ permissions: perms }), 'queue')).status, queue);
    assert.equal((await permission(api({ permissions: perms }), 'modmail')).status, mail);
  });
}
test('verified current ID, targeted username and scoped granular role; no global moderator heuristic', async () => {
  const sdk = api({ permissions: ['posts'] });
  const b = rate();
  assert.deepEqual(await permission(sdk, 'queue', b), { status: 'allowed' });
  assert.deepEqual(sdk.calls, [
    ['community'],
    ['getUserById', context.userId],
    ['getModerators', { username: user.username, pageSize: 2 }],
    ['moderator-page'],
  ]);
  assert.deepEqual(b.calls, [
    'community',
    'current-user',
    'current-user-details',
    'moderator-page',
    'moderator-user-data',
  ]);
});
test('non-moderator empty listing denies and no private queue read', async () => {
  const sdk = api({ modPages: [{ children: [] }] });
  assert.deepEqual(await diagnose(sdk), { status: 'denied', source: 'queue', complete: false });
  assert.ok(!sdk.calls.some((c) => c[0] === 'getModQueue'));
});
test('invalid/logged-out/mismatched context cannot query any user or subreddit', async () => {
  for (const ctx of [
    { ...context, userId: undefined },
    { ...context, userId: 't3_post' },
    { ...context, subredditId: 't5_other' },
    { ...context, subredditName: 'other' },
    { ...context, appSlug: 'wrong' },
  ]) {
    const sdk = api();
    assert.equal((await permission(sdk, 'queue', rate(), ctx)).status, 'denied');
    assert.deepEqual(sdk.calls, []);
  }
});
test('SDK current community mismatch and returned user mismatch deny before moderator listing', async () => {
  for (const sdk of [
    api({ actualSub: { ...installation, subredditId: 't5_other' } }),
    api({ actualUser: { ...user, id: 't2_wrong' } }),
    api({ actualUser: null }),
  ]) {
    assert.equal((await permission(sdk)).status, 'denied');
    assert.ok(!sdk.calls.some((c) => c[0] === 'getModerators'));
  }
});
test('same username with a different account ID cannot authorize', async () => {
  assert.equal(
    (await permission(api({ modPages: [{ children: [moderator(['all'], { id: 't2_other' })] }] })))
      .status,
    'denied',
  );
});
test('different/ambiguous username, multiple rows or continuing page cannot authorize', async () => {
  assert.equal(
    (
      await permission(
        api({ modPages: [{ children: [moderator(['all'], { username: 'other' })] }] }),
      )
    ).status,
    'denied',
  );
  for (const page of [
    { children: [moderator(['all']), moderator(['all'])] },
    { children: [moderator(['all'])], after: 'unexpected' },
    { children: [], after: 'unexpected' },
  ]) {
    const sdk = api({ modPages: [page] });
    assert.equal((await permission(sdk)).status, 'unavailable');
    assert.equal(sdk.calls.filter((c) => c[0] === 'moderator-page').length, 1);
  }
});
test('unknown permissions or raw error never authorize', async () => {
  for (const p of [['posts', 'unrecognized'], null, ['all', 123]]) {
    assert.equal((await permission(api({ permissions: p }))).status, 'unavailable');
  }
  assert.deepEqual(await permission(api({ modPages: [new Error('PRIVATE_SDK_ERROR')] })), {
    status: 'unavailable',
  });
});
test('budget denial before any expected RPC means no subsequent action', async () => {
  for (let n = 1; n <= 5; n++) {
    const sdk = api();
    const b = rate((_op, index) => index === n);
    assert.equal((await permission(sdk, 'queue', b)).status, 'unavailable');
    assert.equal(b.calls.length, n);
    if (n >= 4) assert.ok(!sdk.calls.some((c) => c[0] === 'getModerators'));
  }
});
test('authorized diagnostic returns only aggregate and rechecks moderator permissions fresh', async () => {
  const sdk = api();
  const result = await diagnose(sdk);
  assert.deepEqual(result, {
    status: 'sample-count',
    source: 'queue',
    advertisedCount: 1,
    complete: false,
  });
  assert.equal(sdk.calls.filter((c) => c[0] === 'getModerators').length, 2);
  assert.equal(sdk.calls.filter((c) => c[0] === 'getModQueue').length, 1);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  assert.ok(!JSON.stringify(result).includes('t3_privateid'));
});
test('permission lost or ambiguous after source read discards even the count', async () => {
  for (const finalPage of [
    { children: [] },
    { children: [moderator(['mail'])] },
    { children: [moderator(['all'])], after: 'unexpected' },
    new Error('SENSITIVE'),
  ]) {
    const sdk = api({ modPages: [{ children: [moderator(['posts'])] }, finalPage] });
    const result = await diagnose(sdk);
    assert.ok(['denied', 'unavailable'].includes(result.status));
    assert.ok(!Object.hasOwn(result, 'advertisedCount'));
  }
});
test('modmail diagnostic does not read queue or show conversation IDs', async () => {
  const mail = {
    conversationIds: ['secretconversation'],
    conversations: {
      secretconversation: {
        id: 'secretconversation',
        owner: { id: installation.subredditId, type: 'subreddit' },
      },
    },
  };
  const sdk = api({
    permissions: ['mail'],
    mailPages: [mail, { conversationIds: [], conversations: {} }],
  });
  assert.deepEqual(await diagnose(sdk, 'modmail'), {
    status: 'sample-count',
    source: 'modmail',
    advertisedCount: 1,
    complete: false,
  });
  assert.ok(!sdk.calls.some((c) => c[0] === 'getModQueue'));
});
test('incomplete source shows unavailable rather than misleading zero or partial count', async () => {
  const sdk = api({ queuePage: { children: [], after: 'continuation' } });
  assert.deepEqual(await diagnose(sdk), {
    status: 'unavailable',
    source: 'queue',
    complete: false,
  });
  assert.equal(sdk.calls.filter((c) => c[0] === 'getModerators').length, 1);
});
test('aborted diagnostic does not perform SDK calls', async () => {
  const sdk = api();
  assert.deepEqual(
    await diagnose(sdk, 'queue', rate(), context, installation, AbortSignal.abort()),
    { status: 'unavailable', source: 'queue', complete: false },
  );
  assert.deepEqual(sdk.calls, []);
});

test('missing authorized installation does not disclose data or read from the SDK', async () => {
  const s = api();
  assert.deepEqual(await diagnose(s, 'queue', rate(), context, null), {
    status: 'denied',
    source: 'queue',
    complete: false,
  });
  assert.deepEqual(s.calls, []);
});
