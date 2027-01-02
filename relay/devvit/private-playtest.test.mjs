import test from 'node:test';
import assert from 'node:assert/strict';
import { Listing } from './node_modules/@devvit/reddit/models/Listing.js';
import {
  queueTitle,
  queueBody,
  mailSubject,
  mailBody,
  parsePrivateFixture,
  verifyPrivateFixture,
} from './.build/private-playtest.js';
import { privatePlaytestHandlers } from './.build/private-playtest-menu.js';

const fixture = Object.freeze({
  enabled: true,
  installationKey: 'qa-install',
  epoch: 'qa-v1',
  appSlug: 'qa-app',
  subredditId: 't5_fixture',
  subredditName: 'Fixture',
  queuePostId: 't3_seed',
  mailConversationId: 'mailseed',
});
const ctx = Object.freeze({
  appSlug: fixture.appSlug,
  subredditId: fixture.subredditId,
  subredditName: 'fixture',
  userId: 't2_mod',
});
const menuInput = { location: 'subreddit', targetId: fixture.subredditId };
const user = { id: ctx.userId, username: 'FixtureMod' };
const row = (id = fixture.queuePostId) => ({
  id,
  subredditId: fixture.subredditId,
  userReportReasons: ['PRIVATE_REPORT'],
  modReports: [],
});
const post = () => ({
  id: fixture.queuePostId,
  subredditId: fixture.subredditId,
  subredditName: 'Fixture',
  title: queueTitle,
  body: queueBody,
  authorName: 'PRIVATE_AUTHOR',
});
const mail = () => ({
  conversation: {
    id: fixture.mailConversationId,
    owner: { id: fixture.subredditId, type: 'subreddit' },
    subject: mailSubject,
    state: 'New',
    conversationType: 'sr_user',
    isAuto: false,
    isInternal: false,
    objIds: [{ key: 'messages', id: 'messageone' }],
    messages: {
      messageone: {
        id: 'messageone',
        bodyMarkdown: mailBody,
        body: '<p>PRIVATE_HTML</p>',
        isInternal: false,
        author: { isMod: false, isParticipant: true, name: 'PRIVATE_USER' },
      },
    },
  },
});
function mailPage(ids) {
  return {
    conversationIds: ids,
    conversations: Object.fromEntries(
      ids.map((id) => [
        id,
        { id, owner: { id: fixture.subredditId, type: 'subreddit' }, subject: 'PRIVATE_TITLE' },
      ]),
    ),
  };
}
function sdk(options = {}) {
  const calls = [];
  let communityRead = 0,
    moderatorRead = 0,
    mailRead = 0,
    queueRead = 0;
  const modRow = (p) => ({ ...user, moderatorInfo: { modPermissions: p } });
  return {
    calls,
    async getCurrentSubreddit() {
      calls.push(['community']);
      const fields = options.communities?.[communityRead++] ?? {};
      return {
        id: fixture.subredditId,
        name: fixture.subredditName,
        type: 'private',
        getModerators(opts) {
          calls.push(['moderators', opts]);
          return new Listing({
            pageSize: opts.pageSize,
            fetch: async () => {
              calls.push(['moderator-page']);
              const perms = options.permissions?.[moderatorRead++] ?? ['all'];
              return { children: perms === 'missing' ? [] : [modRow(perms)] };
            },
          });
        },
        getModQueue(opts) {
          calls.push(['queue-list', opts]);
          return new Listing({
            pageSize: opts.pageSize,
            fetch: async () => {
              calls.push(['queue-page']);
              return options.queuePages?.[queueRead++] ?? { children: [row()] };
            },
          });
        },
        ...fields,
      };
    },
    async getUserById(id) {
      calls.push(['user', id]);
      return user;
    },
    async getPostById(id) {
      calls.push(['queue-detail', id]);
      options.detailHook?.();
      if (options.detailError) throw Error('PRIVATE_SDK_ERROR');
      return options.post === undefined ? post() : options.post;
    },
    modMail: {
      async getConversations(opts) {
        calls.push(['mail-page', opts]);
        const index = mailRead++;
        return (
          options.mailPages?.[index] ?? mailPage(index === 0 ? [fixture.mailConversationId] : [])
        );
      },
      async getConversation(opts) {
        calls.push(['mail-detail', opts]);
        options.detailHook?.();
        if (options.detailError) throw Error('PRIVATE_SDK_ERROR');
        return options.mail === undefined ? mail() : options.mail;
      },
    },
  };
}
function budget(deny = () => false) {
  const calls = [];
  let provisioned = 0;
  return {
    calls,
    get provisioned() {
      return provisioned;
    },
    async reserve(op) {
      calls.push(op);
      return !deny(op, calls.length);
    },
    async provision() {
      provisioned++;
      return 'ready';
    },
  };
}
const run = (source, api = sdk(), b = budget(), c = ctx, config = fixture, signal) =>
  verifyPrivateFixture(source, c, config, api, b, signal);
const expectResult = (r, source, status) => {
  assert.deepEqual(r, { source, status, complete: false });
  assert.equal(JSON.stringify(r).includes('PRIVATE'), false);
};

test('exact fixture is copied and immutable, invalid/disabled data cannot activate it', () => {
  const f = { ...fixture };
  const p = parsePrivateFixture(f);
  assert.deepEqual(p, f);
  assert.ok(Object.isFrozen(p));
  f.subredditId = 't5_wrong';
  assert.equal(p.subredditId, fixture.subredditId);
  for (const bad of [
    undefined,
    null,
    [],
    {},
    { ...fixture, enabled: false },
    { ...fixture, enabled: 'true' },
    { ...fixture, endpoint: 'https://example.invalid' },
    { ...fixture, appSlug: 'x' },
    { ...fixture, subredditName: '../other' },
    { ...fixture, queuePostId: 't1_seed' },
    { ...fixture, mailConversationId: 'mail/seed' },
    { ...fixture, epoch: '' },
    { ...fixture, installationKey: '../qa' },
    Object.create(fixture),
  ])
    assert.equal(parsePrivateFixture(bad), undefined, JSON.stringify(bad));
});
for (const source of ['queue', 'modmail']) {
  test(source + ': authorized moderator opens only the fixed detail and revalidates', async () => {
    const api = sdk(),
      b = budget();
    expectResult(await run(source, api, b), source, 'verified');
    assert.equal(api.calls.filter((c) => c[0] === 'moderator-page').length, 2);
    assert.equal(api.calls.filter((c) => c[0] === 'community').length, 3);
    assert.deepEqual(
      api.calls.filter((c) => c[0].endsWith('-detail')),
      source === 'queue'
        ? [['queue-detail', fixture.queuePostId]]
        : [['mail-detail', { conversationId: fixture.mailConversationId, markRead: false }]],
    );
    assert.equal(
      b.calls.filter(
        (op) => op === (source === 'queue' ? 'queue-post-detail' : 'modmail-conversation'),
      ).length,
      1,
    );
  });
  test(
    source +
      ': disabled/missing/mismatched/logged-out context stops before any SDK or quota access',
    async () => {
      for (const [c, f, status] of [
        [ctx, { ...fixture, enabled: false }, 'not-configured'],
        [{ ...ctx, userId: undefined }, fixture, 'denied'],
        [{ ...ctx, subredditId: 't5_other' }, fixture, 'denied'],
        [{ ...ctx, appSlug: 'other-app' }, fixture, 'denied'],
        [{ ...ctx, subredditName: 'other' }, fixture, 'denied'],
      ]) {
        const api = sdk(),
          b = budget();
        expectResult(await run(source, api, b, c, f), source, status);
        assert.deepEqual(api.calls, []);
        assert.deepEqual(b.calls, []);
      }
    },
  );
  test(
    source + ': public, restricted, unknown, wrong tenant and privacy change deny positive output',
    async () => {
      for (const fields of [
        { type: 'public' },
        { type: 'restricted' },
        { type: undefined },
        { id: 't5_wrong' },
      ]) {
        const api = sdk({ communities: [fields] });
        expectResult(await run(source, api), source, 'unavailable');
        assert.deepEqual(api.calls, [['community']]);
      }
      for (const n of [1, 2]) {
        const communities = Array.from({ length: n }, () => ({})).concat({ type: 'public' });
        const api = sdk({ communities });
        expectResult(await run(source, api), source, 'unavailable');
        assert.equal(api.calls.filter((c) => c[0].endsWith('-detail')).length, n === 2 ? 1 : 0);
      }
    },
  );
  test(
    source + ': cross-role, missing membership and revoked permission never report an empty inbox',
    async () => {
      const wrong = source === 'queue' ? ['mail'] : ['posts'];
      for (const permissions of [[wrong], ['missing'], [['all'], wrong]]) {
        const api = sdk({ permissions });
        expectResult(await run(source, api), source, 'denied');
        if (permissions.length === 1)
          assert.ok(!api.calls.some((c) => ['queue-list', 'mail-page'].includes(c[0])));
      }
    },
  );
  test(
    source + ': budget is charged before each SDK call and exhausted budget fails closed',
    async () => {
      const b0 = budget();
      await run(source, sdk(), b0);
      for (let n = 1; n <= b0.calls.length; n++) {
        const b = budget((_op, i) => i === n);
        expectResult(await run(source, sdk(), b), source, 'unavailable');
        assert.equal(b.calls.length, n);
      }
    },
  );
  test(
    source +
      ': cancellation and private SDK errors are sanitized and never produce successful/empty UI',
    async () => {
      const controller = new AbortController();
      const api = sdk({ detailHook: () => controller.abort() });
      expectResult(
        await run(source, api, budget(), ctx, fixture, controller.signal),
        source,
        'unavailable',
      );
      assert.equal(api.calls.filter((c) => c[0] === 'moderator-page').length, 1);
      expectResult(await run(source, sdk({ detailError: true })), source, 'unavailable');
    },
  );
}
test('queue negative observations never fetch another post or assert empty', async () => {
  for (const queuePages of [
    [{ children: [] }],
    [{ children: [row('t3_other')] }],
    [{ children: [row(), row('t3_other')] }],
    [
      { children: [row()], after: 't3_seed' },
      { children: [], after: 'unknown' },
    ],
    [{ children: [{ ...row(), subredditId: 't5_foreign' }] }],
  ]) {
    const api = sdk({ queuePages });
    expectResult(await run('queue', api), 'queue', 'unavailable');
    assert.ok(!api.calls.some((c) => c[0] === 'queue-detail'));
  }
});
test('queue exact post must still be scoped and match both synthetic markers', async () => {
  for (const override of [
    { id: 't3_other' },
    { subredditId: 't5_other' },
    { subredditName: 'other' },
    { title: 'Other title' },
    { body: 'Other content' },
    { body: undefined },
  ])
    expectResult(
      await run('queue', sdk({ post: { ...post(), ...override } })),
      'queue',
      'unavailable',
    );
});
test('mail mismatched scope, unknown/extra seed, duplicate cursor, incomplete data not empty', async () => {
  for (const mailPages of [
    [mailPage([])],
    [mailPage(['other'])],
    [mailPage([fixture.mailConversationId, 'other']), mailPage([])],
    [mailPage([fixture.mailConversationId]), mailPage([fixture.mailConversationId])],
    [{ conversationIds: [fixture.mailConversationId], conversations: {} }],
    [
      {
        conversationIds: [fixture.mailConversationId],
        conversations: {
          [fixture.mailConversationId]: {
            id: fixture.mailConversationId,
            owner: { id: 't5_other' },
          },
        },
      },
    ],
  ]) {
    // Avoid implicit fallback in the test fixture for explicit sequences.
    let index = 0;
    const api = sdk();
    api.modMail.getConversations = async () => {
      api.calls.push(['mail-page']);
      return mailPages[index++];
    };
    expectResult(await run('modmail', api), 'modmail', 'unavailable');
    assert.ok(!api.calls.some((c) => c[0] === 'mail-detail'));
  }
});
test('mail detail rejects foreign owner, missing/malformed refs, private notes, wrong or extra content', async () => {
  for (const mutate of [
    (c) => (c.id = 'other'),
    (c) => (c.owner.id = 't5_other'),
    (c) => (c.subreddit = { id: 't5_other' }),
    (c) => (c.subject = 'Other subject'),
    (c) => (c.conversationType = 'sr_sr'),
    (c) => (c.state = 'Archived'),
    (c) => (c.isInternal = true),
    (c) => (c.isAuto = true),
    (c) => (c.objIds = []),
    (c) => c.objIds.push({ key: 'messages', id: 'missing' }),
    (c) => (c.messages = {}),
    (c) => (c.messages.other = { body: 'PRIVATE' }),
    (c) => (c.messages.messageone.id = 'wrong'),
    (c) => (c.messages.messageone.bodyMarkdown = undefined),
    (c) => (c.messages.messageone.bodyMarkdown = 'PRIVATE_NOT_FIXTURE'),
    (c) => (c.messages.messageone.author.isMod = true),
    (c) => (c.messages.messageone.author.isParticipant = false),
    (c) => (c.messages.messageone.author.isHidden = true),
    (c) => (c.messages.messageone.participatingAs = 'moderator'),
    (c) => (c.messages.messageone.isInternal = true),
  ]) {
    const m = mail();
    mutate(m.conversation);
    expectResult(await run('modmail', sdk({ mail: m })), 'modmail', 'unavailable');
  }
});
test('menu routes never accept caller-supplied scope, seed, identity or extra fields', async () => {
  const api = sdk();
  let factories = 0;
  const h = privatePlaytestHandlers(
    fixture,
    () => ctx,
    api,
    () => {
      factories++;
      return budget();
    },
  );
  for (const body of [
    null,
    [],
    { location: 'post', targetId: 't3_seed' },
    { location: 'subreddit', targetId: 't5_other' },
    { ...menuInput, seedId: 't3_other' },
    { ...menuInput, userId: ctx.userId },
  ]) {
    const r = await h.menu('queue', body);
    assert.match(r.showToast.text, /access denied/);
  }
  assert.equal(factories, 0);
  assert.deepEqual(api.calls, []);
});
test('menu positive read-only preview is specific, private and never claims completeness', async () => {
  const b = budget();
  const h = privatePlaytestHandlers(
    fixture,
    () => ctx,
    sdk(),
    () => b,
  );
  // Separate mock APIs to keep both menu probes independent for this test.
  const q = await h.menu('queue', menuInput);
  assert.equal(q.showForm.form.title, 'Queue fixture verified');
  assert.match(q.showForm.form.description, /completeness remains unknown/);
  assert.deepEqual(
    q.showForm.form.fields.map((f) => [f.disabled, f.defaultValue]),
    [
      [true, queueTitle],
      [true, queueBody],
    ],
  );
  const m = await h.menu('modmail', menuInput);
  assert.equal(m.showForm.form.title, 'Modmail fixture verified');
  assert.match(m.showForm.form.description, /completeness remains unknown/);
  assert.deepEqual(
    m.showForm.form.fields.map((f) => [f.disabled, f.defaultValue]),
    [
      [true, mailSubject],
      [true, mailBody],
    ],
  );
  assert.equal(b.provisioned, 0);
  assert.doesNotMatch(JSON.stringify([q, m]), /PRIVATE|t3_seed|mailseed|navigateTo/);
});
test('only a scoped private install provisions; read menu never provisions even if unavailable', async () => {
  const b = budget(),
    api = sdk();
  const h = privatePlaytestHandlers(
    fixture,
    () => ctx,
    api,
    () => b,
  );
  for (const event of [
    null,
    {},
    { type: 'AppUpgrade' },
    { type: 'AppInstall', subreddit: { id: 't5_forged' } },
  ])
    assert.equal(await h.install(event), 'ignored');
  assert.equal(b.provisioned, 0);
  assert.deepEqual(api.calls, []);
  assert.equal(
    await h.install({ type: 'AppInstall', subreddit: { id: fixture.subredditId } }),
    'ready',
  );
  assert.equal(b.provisioned, 1);
  assert.deepEqual(api.calls, [['community']]);
  const wrong = privatePlaytestHandlers(
    fixture,
    () => ({ ...ctx, subredditId: 't5_other' }),
    api,
    () => b,
  );
  assert.equal(await wrong.install({ type: 'AppInstall' }), 'ignored');
  const publicH = privatePlaytestHandlers(
    fixture,
    () => ctx,
    sdk({ communities: [{ type: 'public' }] }),
    () => b,
  );
  assert.equal(await publicH.install({ type: 'AppInstall' }), 'ignored');
  assert.equal(b.provisioned, 1);
});
