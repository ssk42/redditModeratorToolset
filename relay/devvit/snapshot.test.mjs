// Test the real pinned SDK Listing implementation with synthetic page callbacks.
// It does not instantiate a RedditClient or perform network requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Listing } from './node_modules/@devvit/reddit/models/Listing.js';
import { inspectInstalledSource } from './.build/snapshot.js';

const installation = Object.freeze({
  installationKey: 'fixture-installation-1',
  subredditId: 't5_fixture',
  subredditName: 'Fixture',
});
const bounds = Object.freeze({ pageSize: 2, maxPages: 3, maxItems: 5 });
const makeRow = (id, more = {}) => ({
  id,
  subredditId: installation.subredditId,
  userReportReasons: [],
  modReports: [],
  ...more,
});
const budgetFor = (deny = () => false) => {
  const calls = [];
  return {
    calls,
    async reserve(op) {
      calls.push(op);
      return !deny(op, calls.length);
    },
  };
};

function fixture({
  pages = [],
  mailPages = [],
  current = installation,
  beforeRead,
  afterRead,
} = {}) {
  const calls = [];
  let queuePage = 0;
  let mailPage = 0;
  const api = {
    calls,
    async getCurrentSubreddit() {
      calls.push(['community']);
      return {
        id: current.subredditId,
        name: current.subredditName,
        getModQueue(options) {
          calls.push(['queue', options]);
          assert.equal(options.type, 'all');
          assert.ok(
            !Object.hasOwn(options, 'limit'),
            'do not override the SDK per-page request limit',
          );
          return new Listing({
            pageSize: options.pageSize,
            fetch: async (request) => {
              calls.push(['queue-page', { ...request }]);
              beforeRead?.('queue', queuePage);
              const page = pages[queuePage++];
              if (page instanceof Error) throw page;
              assert.ok(page, 'unexpected queue read');
              afterRead?.('queue', queuePage);
              return page;
            },
          });
        },
      };
    },
    modMail: {
      async getConversations(options) {
        calls.push(['modmail-page', { ...options }]);
        beforeRead?.('modmail', mailPage);
        const page = mailPages[mailPage++];
        if (page instanceof Error) throw page;
        assert.ok(page, 'unexpected modmail read');
        afterRead?.('modmail', mailPage);
        return page;
      },
    },
  };
  return api;
}
const page = (ids, after) => ({
  children: ids.map((id) => (typeof id === 'string' ? makeRow(id) : id)),
  ...(after === undefined ? {} : { after }),
});
const mailPage = (ids, custom = {}) => ({
  conversationIds: ids,
  conversations: Object.fromEntries(
    ids.map((id) => [
      id,
      {
        id,
        subreddit: { id: installation.subredditId },
        ...custom,
      },
    ]),
  ),
});
const check = (api, kind = 'queue', budget = budgetFor(), options = bounds, signal) =>
  inspectInstalledSource(kind, installation, api, budget, options, signal);
function ok(result, expected, pages) {
  assert.equal(result.status, 'advertised-exhausted');
  assert.equal(result.complete, false, 'not authorized production completeness');
  assert.equal(result.pages, pages);
  assert.equal(result.observedCount, expected.length);
  assert.deepEqual(
    result.items.map((x) => x.id),
    expected,
  );
}
function incomplete(result, cause, pages, count) {
  assert.equal(result.status, 'incomplete');
  assert.equal(result.complete, false);
  assert.equal(result.cause, cause);
  assert.equal(result.pages, pages);
  assert.equal(result.observedCount, count);
  assert.equal(Object.hasOwn(result, 'items'), false, 'discard partial IDs and metadata');
  assert.deepEqual(
    Object.keys(result).sort(),
    ['cause', 'complete', 'observedCount', 'pages', 'source', 'status'].sort(),
  );
}

test('genuine SDK Listing drains advertised pages, reserves only actual pages, omits raw/user identity fields', async () => {
  const sensitive = () => {
    throw new Error('unexpected read of sensitive field');
  };
  const reports = [
    {
      reason: 'Repeated content',
      get author() {
        return sensitive();
      },
    },
  ];
  const row = {
    id: 't3_post',
    subredditId: installation.subredditId,
    userReportReasons: ['Spam', '💡'],
    modReports: reports,
    get title() {
      return sensitive();
    },
    get body() {
      return sensitive();
    },
    get authorName() {
      return sensitive();
    },
  };
  const api = fixture({
    pages: [page([row, 't1_comment'], 'next1'), page(['t3_other'], 'next2'), page(['t1_last'])],
  });
  const budget = budgetFor();
  const result = await check(api, 'queue', budget);
  ok(result, ['t3_post', 't1_comment', 't3_other', 't1_last'], 3);
  assert.deepEqual(result.items[0], {
    id: 't3_post',
    reportReasons: ['Spam', '💡', 'Repeated content'],
  });
  assert.deepEqual(budget.calls, ['community', 'queue-page', 'queue-page', 'queue-page']);
  assert.deepEqual(
    api.calls.filter(([op]) => op === 'queue-page'),
    [
      ['queue-page', { limit: 2 }],
      ['queue-page', { after: 'next1', limit: 2 }],
      ['queue-page', { after: 'next2', limit: 2 }],
    ],
  );
  assert.ok(
    Object.isFrozen(result) &&
      Object.isFrozen(result.items) &&
      Object.isFrozen(result.items[0].reportReasons),
  );
  assert.equal(JSON.stringify(result).includes('author'), false);
});
test('empty terminal queue is exhausted, not an authorization error', async () => {
  ok(await check(fixture({ pages: [page([])] })), [], 1);
});
test('empty nonterminal SDK page is incomplete, no unbounded .all loop', async () => {
  const api = fixture({ pages: [page(['t1_start'], 'cursor'), page([], 'cursor')] });
  incomplete(await check(api), 'nonterminal', 2, 1);
  assert.equal(api.calls.filter((c) => c[0] === 'queue-page').length, 2);
});
test('actual SDK .all() would return a truncated slice without consuming requested cap correctly', async () => {
  const listing = new Listing({
    limit: 2,
    pageSize: 3,
    fetch: async () => page(['t1_a', 't1_b', 't1_c']),
  });
  assert.equal((await listing.all()).length, 2);
  assert.equal(listing.hasMore, false);
  assert.equal(listing.children.length, 3, 'hasMore alone is insufficient after a capped .all()');
});
test('terminal page exactly at cap is exhausted; more after cap is not', async () => {
  const max = { ...bounds, maxItems: 2 };
  ok(
    await check(fixture({ pages: [page(['t1_a', 't3_b'])] }), 'queue', budgetFor(), max),
    ['t1_a', 't3_b'],
    1,
  );
  incomplete(
    await check(fixture({ pages: [page(['t1_a', 't3_b'], 'later')] }), 'queue', budgetFor(), max),
    'item-cap',
    1,
    2,
  );
});
test('SDK page larger than configured page size is rejected before reading rows', async () => {
  incomplete(await check(fixture({ pages: [page(['t1_a', 't1_b', 't1_c'])] })), 'malformed', 1, 0);
});
test('buffered extra items at maximum do not become false exhaustion', async () => {
  incomplete(
    await check(fixture({ pages: [page(['t1_a', 't1_b'])] }), 'queue', budgetFor(), {
      ...bounds,
      maxItems: 1,
    }),
    'item-cap',
    1,
    1,
  );
});
test('page cap is checked before a new read, not per buffered item', async () => {
  const b = budgetFor();
  incomplete(
    await check(fixture({ pages: [page(['t1_a', 't1_b'], 'more')] }), 'queue', b, {
      ...bounds,
      maxPages: 1,
    }),
    'page-cap',
    1,
    2,
  );
  assert.deepEqual(b.calls, ['community', 'queue-page']);
});
test('duplicates and moving pages cannot delete prior observations by pretending to be complete', async () => {
  incomplete(
    await check(fixture({ pages: [page(['t1_a'], 'cursor'), page(['t1_a'])] })),
    'duplicate',
    2,
    1,
  );
});
test('distinct rows on a cursor cycle fail closed at the page cap', async () => {
  const api = fixture({
    pages: [page(['t1_a'], 'repeat'), page(['t1_b'], 'repeat'), page(['t1_c'], 'repeat')],
  });
  incomplete(await check(api), 'page-cap', 3, 3);
});
test('invalid current community does not read the queue', async () => {
  const api = fixture({ current: { ...installation, subredditId: 't5_other' } });
  incomplete(await check(api), 'scope-mismatch', 0, 0);
  assert.deepEqual(api.calls, [['community']]);
});
test('case-insensitive verified community name is accepted, lookalike is not', async () => {
  ok(
    await check(
      fixture({ current: { ...installation, subredditName: 'fixture' }, pages: [page([])] }),
    ),
    [],
    1,
  );
  const api = fixture({ current: { ...installation, subredditName: 'different' } });
  incomplete(await check(api), 'scope-mismatch', 0, 0);
});
test('foreign rows discard earlier valid items', async () => {
  incomplete(
    await check(fixture({ pages: [page(['t1_a', makeRow('t3_b', { subredditId: 't5_other' })])] })),
    'scope-mismatch',
    1,
    1,
  );
});
for (const [name, row] of [
  ['invalid full ID', makeRow('t2_user')],
  ['missing owner', makeRow('t3_a', { subredditId: undefined })],
  ['unpaired surrogate', makeRow('t3_a', { userReportReasons: ['\uD800'] })],
  ['blank reason', makeRow('t3_a', { userReportReasons: ['  '] })],
  ['NUL reason', makeRow('t3_a', { userReportReasons: ['bad\0reason'] })],
  ['too long reason in UTF-8', makeRow('t3_a', { userReportReasons: ['💡'.repeat(257)] })],
  ['bad report shape', makeRow('t3_a', { modReports: [{ author: 'fixture' }] })],
  ['too many reports', makeRow('t3_a', { userReportReasons: Array(129).fill('test') })],
  ['missing reasons', makeRow('t3_a', { userReportReasons: undefined })],
]) {
  test(name + ' is omitted with entire partial snapshot', async () => {
    incomplete(
      await check(fixture({ pages: [page([row])] })),
      name === 'missing owner' ? 'scope-mismatch' : 'malformed',
      1,
      0,
    );
  });
}
test('valid maximum byte length, never truncate a reason', async () => {
  ok(
    await check(
      fixture({ pages: [page([makeRow('t3_a', { userReportReasons: ['💡'.repeat(256)] })])] }),
    ),
    ['t3_a'],
    1,
  );
});
test('budget denied at community: no SDK read', async () => {
  const api = fixture();
  incomplete(
    await check(
      api,
      'queue',
      budgetFor(() => true),
    ),
    'budget',
    0,
    0,
  );
  assert.deepEqual(api.calls, []);
});
test('budget denied after first page: no second read and no partial IDs', async () => {
  const api = fixture({ pages: [page(['t1_a'], 'more')] });
  incomplete(
    await check(
      api,
      'queue',
      budgetFor((_op, n) => n === 3),
    ),
    'budget',
    1,
    1,
  );
  assert.equal(api.calls.filter((c) => c[0] === 'queue-page').length, 1);
});
test('cancel before authorization read', async () => {
  const signal = AbortSignal.abort();
  const api = fixture();
  incomplete(await check(api, 'queue', budgetFor(), bounds, signal), 'cancelled', 0, 0);
  assert.deepEqual(api.calls, []);
});
test('cancel during SDK read: discard results without another read', async () => {
  const ac = new AbortController();
  const api = fixture({ pages: [page(['t1_a'], 'more')], afterRead: () => ac.abort() });
  incomplete(await check(api, 'queue', budgetFor(), bounds, ac.signal), 'cancelled', 1, 0);
  assert.equal(api.calls.filter((c) => c[0] === 'queue-page').length, 1);
});
test('opaque SDK exceptions are sanitized and no message text is returned', async () => {
  const result = await check(
    fixture({ pages: [page(['t1_a'], 'more'), new Error('private data fixture')] }),
  );
  incomplete(result, 'sdk-error', 2, 1);
  assert.ok(!JSON.stringify(result).includes('private data fixture'));
});
test('modmail requires a terminal empty page even after short pages', async () => {
  const api = fixture({ mailPages: [mailPage(['conva']), mailPage(['convb']), mailPage([])] });
  const b = budgetFor();
  ok(await check(api, 'modmail', b), ['conva', 'convb'], 3);
  assert.deepEqual(b.calls, ['community', 'modmail-page', 'modmail-page', 'modmail-page']);
  assert.deepEqual(
    api.calls.slice(1).map((c) => c[1]),
    [
      { subreddits: ['Fixture'], state: 'inbox', sort: 'recent', limit: 2 },
      { subreddits: ['Fixture'], state: 'inbox', sort: 'recent', limit: 2, after: 'conva' },
      { subreddits: ['Fixture'], state: 'inbox', sort: 'recent', limit: 2, after: 'convb' },
    ],
  );
});
test('modmail never uses message content or participant metadata', async () => {
  const m = mailPage(['a']);
  Object.defineProperty(m.conversations.a, 'messages', {
    get() {
      throw Error('message access');
    },
  });
  Object.defineProperty(m.conversations.a, 'subject', {
    get() {
      throw Error('subject access');
    },
  });
  Object.defineProperty(m.conversations.a, 'authors', {
    get() {
      throw Error('author access');
    },
  });
  const result = await check(fixture({ mailPages: [m, mailPage([])] }), 'modmail');
  ok(result, ['a'], 2);
  assert.deepEqual(result.items, [{ id: 'a', reportReasons: [] }]);
});
test('exact max modmail items requires separate empty terminal probe', async () => {
  const max = { ...bounds, maxItems: 2 };
  ok(
    await check(
      fixture({ mailPages: [mailPage(['a', 'b']), mailPage([])] }),
      'modmail',
      budgetFor(),
      max,
    ),
    ['a', 'b'],
    2,
  );
  incomplete(
    await check(
      fixture({ mailPages: [mailPage(['a', 'b']), mailPage(['c'])] }),
      'modmail',
      budgetFor(),
      max,
    ),
    'item-cap',
    2,
    2,
  );
});
test('modmail paging repeated ID is rejected; no direct notification from reply', async () => {
  incomplete(
    await check(fixture({ mailPages: [mailPage(['a']), mailPage(['a'])] }), 'modmail'),
    'duplicate',
    2,
    1,
  );
});
test('wrong modmail owner never returns partial conversation IDs', async () => {
  incomplete(
    await check(
      fixture({ mailPages: [mailPage(['a']), mailPage(['b'], { subreddit: { id: 't5_other' } })] }),
      'modmail',
    ),
    'scope-mismatch',
    2,
    1,
  );
});
for (const [name, m] of [
  ['missing map entry', { conversationIds: ['a'], conversations: {} }],
  ['extra map entry', { conversationIds: [], conversations: { a: { id: 'a' } } }],
  ['wrong mapped ID', mailPage(['a'], { id: 'b' })],
  ['missing owner', mailPage(['a'], { subreddit: undefined })],
  ['invalid conversation ID', mailPage(['A private'])],
  ['page oversized', mailPage(['a', 'b', 'c'])],
  ['missing array', { conversations: {} }],
]) {
  test('modmail ' + name, async () =>
    incomplete(await check(fixture({ mailPages: [m] }), 'modmail'), 'malformed', 1, 0),
  );
}
test('modmail short page without a terminal proof remains incomplete', async () => {
  incomplete(
    await check(fixture({ mailPages: [mailPage(['a'])] }), 'modmail', budgetFor(), {
      ...bounds,
      maxPages: 1,
    }),
    'page-cap',
    1,
    1,
  );
});
test('modmail budget denial prevents follow-up', async () => {
  incomplete(
    await check(
      fixture({ mailPages: [mailPage(['a'])] }),
      'modmail',
      budgetFor((_op, n) => n === 3),
    ),
    'budget',
    1,
    1,
  );
});
test('invalid trusted context and bounds fail before any SDK call', async () => {
  for (const [source, install, b] of [
    ['other', installation, bounds],
    ['queue', { ...installation, subredditId: 'other' }, bounds],
    ['queue', { ...installation, installationKey: 'bad:separator' }, bounds],
    ['queue', installation, { ...bounds, maxItems: 0 }],
    ['queue', installation, { ...bounds, maxPages: 21 }],
    ['queue', installation, { ...bounds, pageSize: 101 }],
  ]) {
    const api = fixture();
    const result = await inspectInstalledSource(source, install, api, budgetFor(), b);
    incomplete(result, 'invalid-context', 0, 0);
    assert.deepEqual(api.calls, []);
  }
});

test('SDK 0.15.9 runtime modmail owner shape and declared subreddit shape agree', async () => {
  const first = mailPage(['a'], {
    subreddit: undefined,
    owner: { id: installation.subredditId, type: 'subreddit' },
  });
  const second = mailPage(['b'], { owner: { id: installation.subredditId, type: 'subreddit' } });
  ok(await check(fixture({ mailPages: [first, second, mailPage([])] }), 'modmail'), ['a', 'b'], 3);
});
test('raw modmail owner cannot override a conflicting typed subreddit', async () => {
  const m = mailPage(['a'], { owner: { id: 't5_other', type: 'subreddit' } });
  incomplete(await check(fixture({ mailPages: [m] }), 'modmail'), 'scope-mismatch', 1, 0);
});
test('raw modmail owner must be a subreddit and must have a full matching ID', async () => {
  for (const owner of [
    { type: 'user', id: installation.subredditId },
    { displayName: 'Fixture' },
  ]) {
    const m = mailPage(['a'], { subreddit: undefined, owner });
    incomplete(await check(fixture({ mailPages: [m] }), 'modmail'), 'malformed', 1, 0);
  }
  const m = mailPage(['a'], { subreddit: undefined, owner: { type: 'subreddit', id: 'fixture' } });
  incomplete(await check(fixture({ mailPages: [m] }), 'modmail'), 'scope-mismatch', 1, 0);
});

test('modmail conversation identifiers must be documented unprefixed lower-case base36', async () => {
  for (const id of ['t4_example', 'UPPERCASE', 'dash-id', 'underscore_id']) {
    incomplete(await check(fixture({ mailPages: [mailPage([id])] }), 'modmail'), 'malformed', 1, 0);
  }
});
