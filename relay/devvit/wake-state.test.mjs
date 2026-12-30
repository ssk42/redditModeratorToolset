import test from 'node:test';
import assert from 'node:assert/strict';
import { WakeCoordinator, wakeKey } from './.build/wake-state.js';
import { routeTrigger } from './.build/trigger-router.js';

const enrollment = Object.freeze({
  installationKey: 'fixture-1',
  subredditId: 't5_example',
  source: 'queue',
  epoch: 'epoch1',
});
const other = { ...enrollment, source: 'modmail' };
const policy = Object.freeze({
  minimumIntervalMs: 10,
  initialBackoffMs: 20,
  maxBackoffMs: 80,
  leaseMs: 100,
});
class MemoryCAS {
  records = new Map();
  writes = 0;
  attempts = 0;
  failMode;
  async read(key) {
    return this.records.get(key);
  }
  async compareAndSwap(key, expected, next) {
    this.attempts++;
    if (this.failMode === 'always-conflict') return 'conflict';
    if (this.records.get(key) !== expected) return 'conflict';
    if (this.failMode === 'unavailable') throw Error('private storage diagnostic');
    this.records.set(key, next);
    this.writes++;
    if (this.failMode === 'lost-ack') throw Error('response lost');
    return 'committed';
  }
  state(e = enrollment) {
    return JSON.parse(this.records.get(wakeKey(e)));
  }
}
function fixture() {
  const store = new MemoryCAS();
  return { store, coordinator: new WakeCoordinator(store, policy) };
}
const apply = (c, type, now, e = enrollment) => c.apply(e, { type }, now);
const finish = (c, id, outcome, now, e = enrollment, retryAfterMs) =>
  c.apply(
    e,
    {
      type: 'finish',
      claimId: id,
      outcome,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    },
    now,
  );

test('trigger without explicit enrollment never creates a key', async () => {
  const { store, coordinator: c } = fixture();
  assert.equal((await apply(c, 'hint', 1)).status, 'inactive');
  assert.equal((await apply(c, 'claim', 1)).status, 'inactive');
  assert.equal(store.records.size, 0);
});
test('first explicit enrollment is immediately due, duplicate hints do not count or write', async () => {
  const { store, coordinator: c } = fixture();
  assert.equal((await apply(c, 'enroll', 1)).status, 'enrolled');
  for (let i = 0; i < 200; i++) assert.equal((await apply(c, 'hint', 1)).status, 'coalesced');
  assert.equal(store.writes, 1);
  assert.equal(store.state().pending, true);
  const claim = await apply(c, 'claim', 1);
  assert.deepEqual(claim, { status: 'claimed', claim: { id: 2, until: 101 } });
  assert.equal(store.state().pending, false);
  assert.equal((await apply(c, 'claim', 1)).status, 'not-due');
});
test('a trigger during an in-flight claim survives successful completion and respects minimum interval', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  const { claim } = await apply(c, 'claim', 1);
  assert.equal((await apply(c, 'hint', 2)).status, 'marked');
  assert.equal((await apply(c, 'hint', 2)).status, 'coalesced');
  assert.equal((await finish(c, claim.id, 'committed', 3)).status, 'finished');
  assert.equal(store.state().pending, true);
  assert.equal(store.state().nextAt, 13);
  assert.equal((await apply(c, 'claim', 12)).status, 'not-due');
  const later = await apply(c, 'claim', 13);
  assert.equal(later.status, 'claimed');
  await finish(c, later.claim.id, 'committed', 14);
  assert.equal(store.state().pending, false);
  assert.equal((await apply(c, 'claim', 200)).status, 'not-due');
});
test('retry floor is never shortened by hints or a newer clock', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  let now = 1;
  for (const [failures, delay] of [
    [1, 20],
    [2, 40],
    [3, 80],
    [4, 80],
  ]) {
    const r = await apply(c, 'claim', now);
    assert.equal(r.status, 'claimed');
    await finish(c, r.claim.id, 'retry', now + 1);
    const s = store.state();
    assert.deepEqual([s.failures, s.nextAt], [failures, now + 1 + delay]);
    assert.equal((await apply(c, 'hint', now + 2)).status, 'coalesced');
    assert.equal((await apply(c, 'claim', s.nextAt - 1)).status, 'not-due');
    now = s.nextAt;
  }
  const r = await apply(c, 'claim', now);
  await finish(c, r.claim.id, 'retry', now + 1, enrollment, 1001);
  assert.equal(store.state().nextAt, now + 1002);
});
test('successful reconciliations reset only failure count, not concurrent dirty hints', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  let r = await apply(c, 'claim', 1);
  await finish(c, r.claim.id, 'retry', 2);
  r = await apply(c, 'claim', 22);
  await apply(c, 'hint', 23);
  await finish(c, r.claim.id, 'committed', 24);
  assert.deepEqual(
    [store.state().failures, store.state().pending, store.state().nextAt],
    [0, true, 34],
  );
});
test('expired claim can be reclaimed without another trigger; stale completion does nothing', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  const first = await apply(c, 'claim', 1);
  assert.equal((await finish(c, first.claim.id, 'committed', 101)).status, 'stale-claim');
  const second = await apply(c, 'claim', 101);
  assert.equal(second.status, 'claimed');
  assert.notEqual(first.claim.id, second.claim.id);
  const before = store.records.get(wakeKey(enrollment));
  assert.equal((await finish(c, first.claim.id, 'committed', 102)).status, 'stale-claim');
  assert.equal(store.records.get(wakeKey(enrollment)), before);
});
test('suspended scope ignores hints and claims until explicit authorized resume', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  const r = await apply(c, 'claim', 1);
  await apply(c, 'hint', 2);
  await finish(c, r.claim.id, 'suspend', 3);
  assert.equal(store.state().status, 'suspended');
  assert.equal(store.state().pending, false);
  assert.equal((await apply(c, 'hint', 4)).status, 'inactive');
  assert.equal((await apply(c, 'claim', 5)).status, 'inactive');
  assert.equal((await apply(c, 'resume', 6)).status, 'resumed');
  assert.equal((await apply(c, 'claim', 6)).status, 'claimed');
});
test('revocation invalidates the claimed lease; hints and stale enrollments cannot resurrect it', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  const r = await apply(c, 'claim', 1);
  await apply(c, 'revoke', 2);
  assert.equal(store.state().status, 'revoked');
  assert.equal(store.state().claim, null);
  assert.equal((await finish(c, r.claim.id, 'committed', 3)).status, 'inactive');
  assert.equal((await apply(c, 'hint', 3)).status, 'inactive');
  assert.equal((await apply(c, 'resume', 3)).status, 'inactive');
  assert.equal((await apply(c, 'enroll', 4)).status, 'inactive');
  const next = { ...enrollment, epoch: 'epoch2' };
  assert.equal((await apply(c, 'enroll', 5, next)).status, 'enrolled');
  assert.equal((await apply(c, 'revoke', 6)).status, 'stale-enrollment');
  assert.equal((await apply(c, 'hint', 6)).status, 'stale-enrollment');
  assert.equal((await apply(c, 'claim', 6, next)).status, 'claimed');
  assert.equal(store.state(next).enrollment.epoch, 'epoch2');
});
test('different active enrollment epoch cannot replace an existing one', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 10);
  assert.equal(
    (await apply(c, 'enroll', 11, { ...enrollment, epoch: 'wrong' })).status,
    'stale-enrollment',
  );
  assert.equal(store.records.size, 1);
});
test('queue and modmail, installations and communities have separate state', async () => {
  const { store, coordinator: c } = fixture();
  for (const e of [
    enrollment,
    other,
    { ...enrollment, installationKey: 'fixture-2' },
    { ...enrollment, subredditId: 't5_other' },
  ])
    await apply(c, 'enroll', 1, e);
  await apply(c, 'claim', 2);
  assert.equal(store.records.size, 4);
  assert.equal(store.state(other).pending, true);
  assert.equal(store.state({ ...enrollment, installationKey: 'fixture-2' }).pending, true);
  assert.equal(store.state({ ...enrollment, subredditId: 't5_other' }).pending, true);
});
test('monotonic last change guard rejects backward clock without altering state', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 100);
  assert.equal((await apply(c, 'claim', 99)).status, 'clock-regression');
  assert.equal(store.writes, 1);
});
test('unknown future state, invalid JSON or extra fields are rejected without reset', async () => {
  const key = wakeKey(enrollment);
  for (const raw of ['bad JSON', 'null', '[]', 'x'.repeat(1501)]) {
    const { store, coordinator: c } = fixture();
    store.records.set(key, raw);
    assert.equal((await apply(c, 'enroll', 1)).status, 'corrupt');
    assert.equal(store.records.get(key), raw);
  }
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  const original = store.state();
  for (const s of [
    { ...original, version: 2 },
    { ...original, privateText: 'never persist' },
    { ...original, enrollment: { ...original.enrollment, source: 'modmail' } },
    { ...original, claim: { id: 999, until: 10 } },
    { ...original, pending: 'true' },
    { ...original, status: 'revoked', pending: true },
  ]) {
    store.records.set(key, JSON.stringify(s));
    assert.equal((await apply(c, 'hint', 2)).status, 'corrupt');
  }
});
test('invalid enrollment, command and timestamps do not touch state', async () => {
  const { store, coordinator: c } = fixture();
  for (const [e, command, now] of [
    [{ ...enrollment, installationKey: 'bad:scope' }, { type: 'enroll' }, 1],
    [{ ...enrollment, epoch: '' }, { type: 'enroll' }, 1],
    [enrollment, { type: 'unknown' }, 1],
    [enrollment, { type: 'enroll' }, NaN],
    [enrollment, { type: 'claim' }, -1],
    [enrollment, { type: 'enroll' }, Number.MAX_SAFE_INTEGER],
    [enrollment, { type: 'finish', claimId: 0, outcome: 'committed' }, 1],
    [enrollment, { type: 'finish', claimId: 1, outcome: 'committed', retryAfterMs: 1 }, 1],
    [enrollment, { type: 'finish', claimId: 1, outcome: 'retry', retryAfterMs: -1 }, 1],
  ])
    assert.equal((await c.apply(e, command, now)).status, 'invalid');
  assert.equal(store.records.size, 0);
  assert.throws(() => new WakeCoordinator(store, { ...policy, initialBackoffMs: 0 }), /policy/);
});
test('bounded contention is not a successful claim', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  store.failMode = 'always-conflict';
  const before = store.attempts;
  assert.equal((await apply(c, 'claim', 2)).status, 'contended');
  assert.equal(store.attempts - before, 5);
  assert.equal(store.state().claim, null);
});
test('writers with lost acknowledgements never receive lease ownership or retry ambiguous write', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  store.failMode = 'lost-ack';
  const before = store.attempts;
  assert.deepEqual(await apply(c, 'claim', 1), { status: 'storage-uncertain' });
  assert.equal(store.attempts - before, 1);
  assert.ok(store.state().claim);
  store.failMode = undefined;
  assert.equal((await apply(c, 'claim', 2)).status, 'not-due');
  assert.equal((await apply(c, 'claim', 101)).status, 'claimed');
});
test('one acknowledged claim among 50 concurrently scheduled attempts', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  const results = await Promise.all(Array.from({ length: 50 }, () => apply(c, 'claim', 2)));
  assert.equal(results.filter((x) => x.status === 'claimed').length, 1);
  assert.ok(results.every((x) => ['claimed', 'not-due'].includes(x.status)));
  assert.equal(store.state().claim.id, results.find((x) => x.status === 'claimed').claim.id);
});
test('simultaneous mark and finish cannot swallow pending work', async () => {
  for (const order of ['hint-first', 'finish-first']) {
    const { store, coordinator: c } = fixture();
    await apply(c, 'enroll', 1);
    const { claim } = await apply(c, 'claim', 1);
    const a = () => apply(c, 'hint', 2),
      b = () => finish(c, claim.id, 'committed', 2);
    await Promise.all(order === 'hint-first' ? [a(), b()] : [b(), a()]);
    assert.equal(store.state().pending, true);
    assert.equal(store.state().claim, null);
  }
});
test('concurrent revocation and completion leave revoked tombstone', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  const { claim } = await apply(c, 'claim', 1);
  await Promise.all([apply(c, 'revoke', 2), finish(c, claim.id, 'committed', 2)]);
  assert.equal(store.state().status, 'revoked');
  assert.equal(store.state().claim, null);
});
test('randomized model invariants across 25,000 deterministic operations', async () => {
  const { store, coordinator: c } = fixture();
  let x = 0xbadc0de;
  const rand = () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x >>> 0;
  };
  let now = 1,
    epoch = 1,
    e = enrollment;
  await apply(c, 'enroll', now, e);
  let claimed = [];
  for (let i = 0; i < 25_000; i++) {
    now += rand() % 6;
    const action = rand() % 9;
    const before = store.state(e);
    let result;
    if (action === 0) result = await apply(c, 'hint', now, e);
    else if (action === 1) {
      result = await apply(c, 'claim', now, e);
      if (result.claim) claimed.push(result.claim.id);
    } else if (action === 2 || action === 3 || action === 4) {
      const claimId = claimed.length ? claimed[rand() % claimed.length] : 1;
      result = await finish(c, claimId, ['committed', 'retry', 'suspend'][action - 2], now, e);
      if (result.status === 'finished' && before.pending && action === 2)
        assert.equal(store.state(e).pending, true);
    } else if (action === 5) result = await apply(c, 'resume', now, e);
    else if (action === 6) result = await apply(c, 'revoke', now, e);
    else if (action === 7 && before.status === 'revoked') {
      e = { ...e, epoch: 'epoch' + ++epoch };
      result = await apply(c, 'enroll', now, e);
    } else result = await apply(c, 'hint', now, e);
    const after = store.state(e);
    assert.ok(after.revision === before.revision || after.revision === before.revision + 1);
    if (after.status !== 'enabled') {
      assert.equal(after.pending, false);
      assert.equal(after.claim, null);
    }
    if (result.status === 'claimed') {
      assert.equal(after.pending, false);
      assert.deepEqual(after.claim, result.claim);
    }
    if (result.status === 'marked') assert.equal(after.nextAt, before.nextAt);
    assert.ok(after.failures >= 0 && after.failures <= 30);
    assert.equal(after.enrollment.source, 'queue');
  }
});

const ctx = {
  appSlug: 'fixture-app',
  subredditId: enrollment.subredditId,
  subredditName: 'Example',
};
function registered(overrides = {}) {
  return {
    appSlug: ctx.appSlug,
    installationKey: enrollment.installationKey,
    subredditId: ctx.subredditId,
    subredditName: 'example',
    enrollments: { queue: enrollment, modmail: other },
    ...overrides,
  };
}
function registry(value) {
  const reads = [];
  return {
    reads,
    async findInstallation(...args) {
      reads.push(args);
      return value;
    },
  };
}

test('router uses trusted context + registry, ignores body installation/user IDs and persists no report text', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  const r = registry(registered());
  const { claim } = await apply(c, 'claim', 1);
  const crafted = {
    type: 'PostReport',
    installationKey: 'forged',
    subredditId: 't5_other',
    accountId: 'fake',
    subreddit: { id: ctx.subredditId },
    reason: 'PRIVATE_REPORT',
    post: { body: 'PRIVATE_BODY' },
  };
  assert.equal((await routeTrigger(ctx, crafted, r, c, 2)).status, 'marked');
  assert.deepEqual(r.reads, [[ctx.appSlug, ctx.subredditId]]);
  const raw = store.records.get(wakeKey(enrollment));
  assert.ok(!/PRIVATE|forged|fake|t5_other/.test(raw));
  assert.equal((await finish(c, claim.id, 'committed', 3)).status, 'finished');
  assert.equal(store.state().pending, true);
});
test('modmail trigger routes only to the independently enrolled source', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  await apply(c, 'enroll', 1, other);
  await apply(c, 'claim', 1);
  await apply(c, 'claim', 1, other);
  const r = registry(registered());
  assert.equal(
    (
      await routeTrigger(
        ctx,
        {
          type: 'ModMail',
          conversationSubreddit: { id: ctx.subredditId },
          conversationId: 'PRIVATE_CONV',
          messageId: 'PRIVATE_MESSAGE',
        },
        r,
        c,
        2,
      )
    ).status,
    'marked',
  );
  assert.equal(store.state().pending, false);
  assert.equal(store.state(other).pending, true);
  assert.ok(!JSON.stringify([...store.records]).includes('PRIVATE'));
});
test('deletion hint only marks dirty; no cleanup IDs or content persisted', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  await apply(c, 'claim', 1);
  assert.equal(
    (
      await routeTrigger(
        ctx,
        { type: 'CommentDelete', commentId: 't1_privateid' },
        registry(registered()),
        c,
        2,
      )
    ).status,
    'marked',
  );
  assert.ok(!JSON.stringify([...store.records]).includes('t1_privateid'));
});
test('mismatched registry/app/community, disabled enrollment or payload never writes', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  await apply(c, 'claim', 1);
  const event = { type: 'PostReport' };
  for (const [reg, expected, eventOverride] of [
    [undefined, 'ignored'],
    [registered({ appSlug: 'wrong' }), 'registry-mismatch'],
    [registered({ subredditId: 't5_other' }), 'registry-mismatch'],
    [registered({ subredditName: 'other' }), 'registry-mismatch'],
    [
      registered({ enrollments: { queue: { ...enrollment, source: 'modmail' } } }),
      'registry-mismatch',
    ],
    [
      registered({ enrollments: { queue: { ...enrollment, installationKey: 'wrong' } } }),
      'registry-mismatch',
    ],
    [
      registered({ enrollments: { queue: { ...enrollment, subredditId: 't5_other' } } }),
      'registry-mismatch',
    ],
    [registered({ enrollments: {} }), 'ignored'],
    [registered(), 'ignored', { type: 'PostReport', subreddit: { id: 't5_other' } }],
    [registered(), 'ignored', { type: 'PostCreate' }],
  ])
    assert.equal(
      (await routeTrigger(ctx, eventOverride ?? event, registry(reg), c, 2)).status,
      expected,
    );
  assert.equal(store.state().pending, false);
});
test('registry errors and absent/invalid server context do not read or write unrelated state', async () => {
  const { store, coordinator: c } = fixture();
  const r = registry(registered());
  assert.equal(
    (await routeTrigger({ ...ctx, subredditId: 'invalid' }, { type: 'PostReport' }, r, c, 1))
      .status,
    'ignored',
  );
  assert.deepEqual(r.reads, []);
  assert.equal(
    (
      await routeTrigger(
        ctx,
        { type: 'PostReport' },
        {
          findInstallation: async () => {
            throw Error('sensitive');
          },
        },
        c,
        1,
      )
    ).status,
    'registry-unavailable',
  );
  assert.equal(store.records.size, 0);
});

test('late hint observed before a concurrent finish is still marked without shortening the cooldown', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  const { claim } = await apply(c, 'claim', 1);
  await finish(c, claim.id, 'committed', 3);
  assert.equal((await apply(c, 'hint', 2)).status, 'marked');
  assert.equal(store.state().pending, true);
  assert.deepEqual([store.state().lastChangeAt, store.state().nextAt], [3, 13]);
});
test('explicit matching-epoch revocation survives a small server-clock regression', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 100);
  await apply(c, 'claim', 101);
  assert.equal((await apply(c, 'revoke', 99)).status, 'revoked');
  assert.deepEqual(
    [store.state().status, store.state().claim, store.state().lastChangeAt],
    ['revoked', null, 101],
  );
});
test('workers with a different policy cannot claim or shorten cooldown, but can explicitly revoke matched epoch', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  const otherWorker = new WakeCoordinator(store, { ...policy, minimumIntervalMs: 1 });
  assert.equal((await apply(otherWorker, 'claim', 1)).status, 'policy-mismatch');
  assert.equal((await apply(otherWorker, 'hint', 2)).status, 'policy-mismatch');
  assert.equal((await apply(otherWorker, 'revoke', 2)).status, 'revoked');
  assert.equal(store.state().status, 'revoked');
});

test('unexpected store result cannot disclose ownership', async () => {
  const { store, coordinator: c } = fixture();
  await apply(c, 'enroll', 1);
  store.compareAndSwap = async () => ({ status: 'maybe' });
  assert.deepEqual(await apply(c, 'claim', 1), { status: 'storage-uncertain' });
});
