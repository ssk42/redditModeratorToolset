import test from 'node:test';
import assert from 'node:assert/strict';
import { RedisKeyScope } from '@devvit/redis';
import { DevvitCAS } from './.build/redis-store.js';
import { wakeKey } from './.build/wake-state.js';
import { budgetKey } from './.build/read-budget.js';

const binding = { installationKey: 'fixture', subredditId: 't5_fixture' };
const key = wakeKey({ ...binding, source: 'queue', epoch: 'epoch' });
const quota = budgetKey({ ...binding, epoch: 'epoch' });
function fixture({ value, reply = ['OK'], raise, discardError = false } = {}) {
  const calls = [];
  const client = {
    scope: RedisKeyScope.INSTALLATION,
    async get(k) {
      calls.push(['get', k]);
      if (raise === 'get') throw Error('fixture read error');
      return value;
    },
    async watch(k) {
      calls.push(['watch', k]);
      if (raise === 'watch') throw Error('fixture watch error');
      return {
        async multi() {
          calls.push(['multi']);
          if (raise === 'multi') throw Error('fixture multi error');
        },
        async set(k, v) {
          calls.push(['set', k, v]);
          if (raise === 'set') throw Error('fixture set error');
        },
        async exec() {
          calls.push(['exec']);
          if (raise === 'exec') throw Error('fixture lost ack');
          return reply;
        },
        async discard() {
          calls.push(['discard']);
          if (discardError) throw Error('fixture discard error');
        },
      };
    },
  };
  return { client, calls, store: new DevvitCAS(client, binding) };
}
test('constructor and every operation require installation-local, explicitly bound keys', async () => {
  const { client, store, calls } = fixture();
  assert.throws(
    () => new DevvitCAS({ ...client, scope: RedisKeyScope.GLOBAL }, binding),
    /installation/,
  );
  assert.throws(() => new DevvitCAS(client, { ...binding, installationKey: 'bad:key' }), /scope/);
  for (const bad of [
    'unrelated',
    wakeKey({ ...binding, subredditId: 't5_other', epoch: 'e', source: 'queue' }),
    budgetKey({ ...binding, installationKey: 'other', epoch: 'e' }),
  ]) {
    await assert.rejects(store.read(bad), /scope/);
    await assert.rejects(store.compareAndSwap(bad, undefined, 'x'), /scope/);
  }
  await assert.rejects(store.compareAndSwap(key, undefined, 'x'.repeat(1501)), /value/);
  assert.deepEqual(calls, []);
  client.scope = RedisKeyScope.GLOBAL;
  await assert.rejects(store.read(key), /scope/);
});
test('both known bound source and budget keys may be read, missing null normalized', async () => {
  const { store, calls } = fixture({ value: null });
  assert.equal(await store.read(key), undefined);
  assert.equal(await store.read(quota), undefined);
  assert.deepEqual(calls, [
    ['get', key],
    ['get', quota],
  ]);
});
test('successful CAS uses WATCH, ordinary read, MULTI, one SET, then exact acknowledged EXEC', async () => {
  const { store, calls } = fixture({ value: 'old' });
  assert.equal(await store.compareAndSwap(key, 'old', 'next'), 'committed');
  assert.deepEqual(calls, [
    ['watch', key],
    ['get', key],
    ['multi'],
    ['set', key, 'next'],
    ['exec'],
  ]);
});
test('changed read releases watch without sending SET', async () => {
  const { store, calls } = fixture({ value: 'current' });
  assert.equal(await store.compareAndSwap(key, 'older', 'next'), 'conflict');
  assert.deepEqual(calls, [['watch', key], ['get', key], ['discard']]);
});
test('known watch abort shape is a conflict; do not discard a completed EXEC', async () => {
  for (const reply of [[], null]) {
    const { store, calls } = fixture({ reply });
    assert.equal(await store.compareAndSwap(key, undefined, 'next'), 'conflict');
    assert.equal(calls.at(-1)[0], 'exec');
  }
});
test('unknown EXEC shape is not commit or known conflict, even if SET might have committed', async () => {
  for (const reply of [[null], [''], ['OK', 'extra'], { result: 'OK' }, true, undefined]) {
    // explicit undefined in a default parameter yields ['OK']; skip it here.
    if (reply === undefined) continue;
    const { store, calls } = fixture({ reply });
    await assert.rejects(store.compareAndSwap(key, undefined, 'next'), /uncertain/);
    assert.equal(calls.at(-1)[0], 'exec');
  }
});
test('failures before EXEC release the watched transaction; no unsafe retry', async () => {
  for (const raise of ['get', 'multi', 'set']) {
    const { store, calls } = fixture({ raise });
    await assert.rejects(store.compareAndSwap(key, undefined, 'next'));
    assert.equal(calls.at(-1)[0], 'discard');
    assert.ok(!calls.some((x) => x[0] === 'exec'));
  }
  const { store, calls } = fixture({ raise: 'watch' });
  await assert.rejects(store.compareAndSwap(key, undefined, 'next'));
  assert.deepEqual(calls, [['watch', key]]);
});
test('lost EXEC acknowledgment remains uncertain even when discard also fails', async () => {
  const { store, calls } = fixture({ raise: 'exec', discardError: true });
  await assert.rejects(store.compareAndSwap(key, undefined, 'next'), /lost ack/);
  assert.deepEqual(calls.slice(-2), [['exec'], ['discard']]);
});
test('known read conflict whose watch cannot be released becomes uncertain, not retryable', async () => {
  const { store, calls } = fixture({ value: 'current', discardError: true });
  await assert.rejects(store.compareAndSwap(key, 'older', 'next'), /release uncertain/);
  assert.deepEqual(calls, [['watch', key], ['get', key], ['discard']]);
});
