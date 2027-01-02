import test from 'node:test';
import assert from 'node:assert/strict';
import { InstallationBudget, budgetKey } from './.build/read-budget.js';

const scope = { installationKey: 'fixture', subredditId: 't5_fixture', epoch: 'epoch1' };
const policy = { capacity: 3, refillEveryMs: 10 };
class Store {
  records = new Map();
  writes = 0;
  mode;
  async read(k) {
    if (this.mode === 'read-error') throw Error('read');
    return this.records.get(k);
  }
  async compareAndSwap(k, expected, next) {
    if (this.mode === 'conflict') return 'conflict';
    if (this.records.get(k) !== expected) return 'conflict';
    this.records.set(k, next);
    this.writes++;
    if (this.mode === 'lost') throw Error('ack lost');
    return 'committed';
  }
  state(s = scope) {
    return JSON.parse(this.records.get(budgetKey(s)));
  }
}
function fixture() {
  let now = 1;
  const store = new Store();
  const clock = () => now;
  return {
    store,
    budget: new InstallationBudget(store, scope, policy, clock),
    clock,
    setNow(n) {
      now = n;
    },
  };
}
test('reservation must be explicitly provisioned and does not create missing rows', async () => {
  const { store, budget } = fixture();
  assert.equal(await budget.reserve('queue-page'), false);
  assert.equal(store.records.size, 0);
  assert.equal(await budget.provision(), 'ready');
  assert.equal(store.state().creditMs, 30);
});
test('queue, mail and permission reads share the installation budget across objects', async () => {
  const { store, budget, clock } = fixture();
  const peer = new InstallationBudget(store, scope, policy, clock);
  await budget.provision();
  assert.equal(await budget.reserve('queue-page'), true);
  assert.equal(await peer.reserve('modmail-page'), true);
  assert.equal(await budget.reserve('moderator-page'), true);
  assert.equal(await peer.reserve('current-user'), false);
  assert.equal(store.state().creditMs, 0);
});
test('integer time credit accrues precisely, never rounds an early read up', async () => {
  const { store, budget, setNow } = fixture();
  await budget.provision();
  for (let i = 0; i < 3; i++) assert.equal(await budget.reserve('queue-page'), true);
  setNow(10);
  assert.equal(await budget.reserve('modmail-page'), false);
  setNow(11);
  assert.equal(await budget.reserve('modmail-page'), true);
  assert.equal(store.state().creditMs, 0);
  setNow(16);
  assert.equal(await budget.reserve('current-user'), false);
  setNow(24);
  assert.equal(await budget.reserve('current-user'), true);
  assert.equal(store.state().creditMs, 3);
  setNow(10000);
  assert.equal(await budget.reserve('community'), true);
  assert.equal(store.state().creditMs, 20);
});
test('same-epoch reprovision does not reset a spent budget', async () => {
  const { store, budget } = fixture();
  await budget.provision();
  await budget.reserve('queue-page');
  assert.equal(await budget.provision(), 'ready');
  assert.equal(store.state().creditMs, 20);
});
test('cooldown zeroes credit and late shorter feedback cannot shorten or restore allowance', async () => {
  const { store, budget, setNow } = fixture();
  await budget.provision();
  assert.equal(await budget.deferUntil(100), 'ready');
  assert.equal(store.state().creditMs, 0);
  setNow(20);
  assert.equal(await budget.deferUntil(50), 'ready');
  assert.equal(store.state().blockedUntil, 100);
  setNow(99);
  assert.equal(await budget.reserve('queue-page'), false);
  setNow(100);
  assert.equal(await budget.reserve('modmail-page'), false);
  setNow(109);
  assert.equal(await budget.reserve('queue-page'), false);
  setNow(110);
  assert.equal(await budget.reserve('modmail-page'), true);
});
test('extended cooldown and clock regressions do not grant early capacity', async () => {
  const { store, budget, setNow } = fixture();
  await budget.provision();
  setNow(2);
  await budget.deferUntil(100);
  setNow(10);
  await budget.deferUntil(140);
  assert.equal(store.state().blockedUntil, 140);
  setNow(9);
  assert.equal(await budget.reserve('community'), false);
  setNow(149);
  assert.equal(await budget.reserve('community'), false);
  setNow(150);
  assert.equal(await budget.reserve('community'), true);
});
test('unknown or malformed operation and invalid policy never create/consume tokens', async () => {
  const { store, budget, clock, setNow } = fixture();
  assert.throws(
    () => new InstallationBudget(store, scope, { capacity: 0, refillEveryMs: 10 }, clock),
    /configuration/,
  );
  await budget.provision();
  assert.equal(await budget.reserve('unknown'), false);
  assert.equal(await budget.deferUntil(Number.MAX_SAFE_INTEGER), 'invalid');
  setNow(NaN);
  assert.equal(await budget.reserve('community'), false);
  assert.equal(store.state().creditMs, 30);
});
test('configuration mismatch cannot restore capacity, explicit matching-epoch revoke works anyway', async () => {
  const { store, budget, clock } = fixture();
  await budget.provision();
  await budget.reserve('queue-page');
  const different = new InstallationBudget(store, scope, { ...policy, capacity: 100 }, clock);
  assert.equal(await different.provision(), 'policy-mismatch');
  assert.equal(await different.reserve('queue-page'), false);
  assert.equal(store.state().creditMs, 20);
  assert.equal(await different.revoke(), 'revoked');
  assert.equal(await budget.reserve('queue-page'), false);
});
test('revoked old epoch cannot automatically provision or use the new lifecycle', async () => {
  const { store, budget, clock, setNow } = fixture();
  await budget.provision();
  assert.equal(await budget.revoke(), 'revoked');
  assert.equal(await budget.provision(), 'revoked');
  assert.equal(await budget.reserve('queue-page'), false);
  setNow(2);
  const fresh = new InstallationBudget(store, { ...scope, epoch: 'epoch2' }, policy, clock);
  assert.equal(await fresh.provision(), 'ready');
  assert.equal(await budget.revoke(), 'stale-enrollment');
  assert.equal(await budget.reserve('queue-page'), false);
  assert.equal(await fresh.reserve('queue-page'), true);
});
test('corrupt or wrong-scope budget is never reset by reads or provision', async () => {
  const { store, budget } = fixture();
  const key = budgetKey(scope);
  await budget.provision();
  const s = store.state();
  for (const raw of [
    'bad JSON',
    'null',
    JSON.stringify({ ...s, version: 2 }),
    JSON.stringify({ ...s, creditMs: 999 }),
    JSON.stringify({ ...s, scope: { ...scope, subredditId: 't5_other' } }),
    JSON.stringify({ ...s, creditMs: -1 }),
    JSON.stringify({ ...s, unexpected: 'private' }),
  ]) {
    store.records.set(key, raw);
    assert.equal(await budget.provision(), 'corrupt');
    assert.equal(await budget.reserve('queue-page'), false);
    assert.equal(store.records.get(key), raw);
  }
});
test('ambiguous writes burn a token conservatively but do not authorize the call or retry', async () => {
  const { store, budget } = fixture();
  await budget.provision();
  store.mode = 'lost';
  const before = store.writes;
  assert.equal(await budget.reserve('queue-page'), false);
  assert.equal(store.writes, before + 1);
  assert.equal(store.state().creditMs, 20);
  store.mode = undefined;
  assert.equal(await budget.reserve('queue-page'), true);
});
test('bounded known conflicts or read errors never grant quota', async () => {
  const { store, budget } = fixture();
  await budget.provision();
  for (const mode of ['conflict', 'read-error']) {
    store.mode = mode;
    assert.equal(await budget.reserve('queue-page'), false);
  }
  assert.equal(store.state().creditMs, 30);
});
test('100 concurrent requests through independent clients cannot exceed three-token burst', async () => {
  const { store, budget, clock } = fixture();
  await budget.provision();
  const results = await Promise.all(
    Array.from({ length: 100 }, (_, i) =>
      new InstallationBudget(store, scope, policy, clock).reserve(
        i % 2 === 0 ? 'queue-page' : 'modmail-page',
      ),
    ),
  );
  assert.equal(results.filter(Boolean).length, 3);
  assert.equal(store.state().creditMs, 0);
});
test('separate installation or subreddit budgets do not share quota', async () => {
  const { store, budget, clock } = fixture();
  await budget.provision();
  const other = { ...scope, subredditId: 't5_other' };
  const peer = new InstallationBudget(store, other, policy, clock);
  await peer.provision();
  for (let i = 0; i < 3; i++) assert.equal(await budget.reserve('queue-page'), true);
  assert.equal(await peer.reserve('queue-page'), true);
  assert.equal(store.state(other).creditMs, 20);
  assert.equal(store.state().creditMs, 0);
});
test('randomized token conservation reference model over 20,000 operations', async () => {
  const { store, budget, setNow } = fixture();
  await budget.provision();
  let credit = 30,
    last = 1,
    blocked = 0,
    now = 1,
    x = 0xdec30;
  const rand = () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x >>> 0;
  };
  for (let n = 0; n < 20_000; n++) {
    now += rand() % 5;
    setNow(now);
    if (rand() % 20 === 0) {
      const d = now + (rand() % 30);
      assert.equal(await budget.deferUntil(d), 'ready');
      if (d > now && d > blocked) {
        blocked = d;
        credit = 0;
        last = now;
      }
    } else {
      const available = Math.min(30, credit + Math.max(0, now - Math.max(last, blocked)));
      const expected = now >= blocked && available >= 10;
      const actual = await budget.reserve(n % 2 ? 'modmail-page' : 'queue-page');
      assert.equal(actual, expected);
      if (expected) {
        credit = available - 10;
        last = now;
      }
    }
    const s = store.state();
    assert.deepEqual([s.creditMs, s.lastAt, s.blockedUntil], [credit, last, blocked]);
  }
});

test('revocation and longer absolute cooldown are safe during clock regression', async () => {
  const { store, budget, setNow } = fixture();
  await budget.provision();
  setNow(100);
  await budget.reserve('queue-page');
  setNow(99);
  assert.equal(await budget.deferUntil(200), 'ready');
  assert.equal(store.state().blockedUntil, 200);
  assert.equal(store.state().lastAt, 100);
  assert.equal(await budget.revoke(), 'revoked');
  assert.equal(store.state().status, 'revoked');
});

test('unexpected store result and failed clock must never grant a read', async () => {
  const { store, budget } = fixture();
  await budget.provision();
  store.compareAndSwap = async () => ({ status: 'maybe' });
  assert.equal(await budget.reserve('community'), false);
  assert.equal(
    await new InstallationBudget(store, scope, policy, () => {
      throw Error('clock');
    }).reserve('community'),
    false,
  );
});
