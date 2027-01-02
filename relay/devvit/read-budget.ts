// A durable, installation-local budget shared by queue, modmail and moderator
// diagnostics. Operator-selected fixture quotas are NOT Reddit's actual limits.
// No global Redis, credentials, API access, or production scheduler is included.
import type { AtomicStore } from './wake-state.js';
import type { ReadBudget } from './moderator-diagnostic.js';

export type BudgetScope = Readonly<{
  installationKey: string;
  subredditId: `t5_${string}`;
  // Registry-owned installation lifecycle, not caller/user-supplied.
  epoch: string;
}>;
export type BudgetPolicy = Readonly<{ capacity: number; refillEveryMs: number }>;
type State = Readonly<{
  version: 1;
  scope: BudgetScope;
  revision: number;
  policy: BudgetPolicy;
  status: 'active' | 'revoked';
  creditMs: number;
  lastAt: number;
  blockedUntil: number;
}>;
type Status =
  | 'ready'
  | 'revoked'
  | 'inactive'
  | 'policy-mismatch'
  | 'stale-enrollment'
  | 'invalid'
  | 'corrupt'
  | 'clock-regression'
  | 'contended'
  | 'storage-uncertain';
type Change = { result: Status; next?: State };
const maxDuration = 24 * 60 * 60_000;
const maxTime = 4_102_444_800_000;
const opaque = /^[A-Za-z0-9_-]{1,128}$/;
const subreddit = /^t5_[a-z0-9]{1,120}$/;
export const budgetKeyPattern = /^relay-devvit:budget:v1:[A-Za-z0-9_-]{1,128}:t5_[a-z0-9]{1,120}$/;
const operations = new Set([
  'community',
  'queue-page',
  'modmail-page',
  'current-user',
  'current-user-details',
  'moderator-page',
  'moderator-user-data',
  'modmail-conversation',
  'queue-post-detail',
]);
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const int = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
function exact(v: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}
function validScope(s: unknown): s is BudgetScope {
  return (
    object(s) &&
    typeof s.installationKey === 'string' &&
    opaque.test(s.installationKey) &&
    typeof s.subredditId === 'string' &&
    subreddit.test(s.subredditId) &&
    typeof s.epoch === 'string' &&
    opaque.test(s.epoch)
  );
}
const scopeCopy = (s: BudgetScope): BudgetScope => ({
  installationKey: s.installationKey,
  subredditId: s.subredditId,
  epoch: s.epoch,
});
export function budgetKey(s: BudgetScope): string {
  if (!validScope(s)) throw new Error('invalid budget scope');
  return 'relay-devvit:budget:v1:' + s.installationKey + ':' + s.subredditId;
}
function validPolicy(p: unknown): p is BudgetPolicy {
  return object(p) && int(p.capacity, 1, 1000) && int(p.refillEveryMs, 1, maxDuration);
}
const policyCopy = (p: BudgetPolicy): BudgetPolicy => ({
  capacity: p.capacity,
  refillEveryMs: p.refillEveryMs,
});
function parse(raw: string, key: string): State | undefined {
  if (typeof raw !== 'string' || raw.length > 1500) return;
  let s: unknown;
  try {
    s = JSON.parse(raw);
  } catch {
    return;
  }
  if (
    !object(s) ||
    !exact(s, [
      'version',
      'scope',
      'revision',
      'policy',
      'status',
      'creditMs',
      'lastAt',
      'blockedUntil',
    ]) ||
    s.version !== 1 ||
    !validScope(s.scope) ||
    !exact(s.scope, ['installationKey', 'subredditId', 'epoch']) ||
    budgetKey(s.scope) !== key ||
    !int(s.revision, 1, Number.MAX_SAFE_INTEGER) ||
    !validPolicy(s.policy) ||
    !exact(s.policy, ['capacity', 'refillEveryMs']) ||
    (s.status !== 'active' && s.status !== 'revoked') ||
    !int(s.creditMs, 0, s.policy.capacity * s.policy.refillEveryMs) ||
    !int(s.lastAt, 0, maxTime) ||
    !int(s.blockedUntil, 0, maxTime) ||
    s.blockedUntil > s.lastAt + maxDuration ||
    (s.status === 'revoked' && s.creditMs !== 0)
  )
    return;
  return s as State;
}
const samePolicy = (a: BudgetPolicy, b: BudgetPolicy) =>
  a.capacity === b.capacity && a.refillEveryMs === b.refillEveryMs;

// One token costs refillEveryMs units of integer time credit; one unit accrues
// per millisecond. This avoids fractional-token rounding or drift.
export class InstallationBudget implements ReadBudget {
  #scope: BudgetScope;
  #policy: BudgetPolicy;
  #key: string;
  constructor(
    private readonly store: AtomicStore,
    scope: BudgetScope,
    policy: BudgetPolicy,
    private readonly clock: () => number = Date.now,
  ) {
    if (!validScope(scope) || !validPolicy(policy)) throw new Error('invalid budget configuration');
    this.#scope = scopeCopy(scope);
    this.#policy = policyCopy(policy);
    this.#key = budgetKey(scope);
  }
  #initial(now: number, revision: number): State {
    return {
      version: 1,
      scope: this.#scope,
      revision,
      policy: this.#policy,
      status: 'active',
      creditMs: this.#policy.capacity * this.#policy.refillEveryMs,
      lastAt: now,
      blockedUntil: 0,
    };
  }
  async #mutate(
    action: (s: State | undefined, now: number) => Change,
    allowClockRegression = false,
  ): Promise<Status> {
    let now: number;
    try {
      now = this.clock();
    } catch {
      return 'storage-uncertain';
    }
    if (!int(now, 0, maxTime - maxDuration)) return 'invalid';
    for (let attempt = 0; attempt < 5; attempt++) {
      let raw;
      try {
        raw = await this.store.read(this.#key);
      } catch {
        return 'storage-uncertain';
      }
      const s = raw === undefined ? undefined : parse(raw, this.#key);
      if (raw !== undefined && !s) return 'corrupt';
      if (s && now < s.lastAt && !allowClockRegression) return 'clock-regression';
      // Revoking access or extending an absolute cooldown is safe at the
      // persisted high-water clock. Token grants must never use this clamp.
      const { result, next } = action(s, s && allowClockRegression ? Math.max(now, s.lastAt) : now);
      if (!next) return result;
      let resultWrite;
      try {
        resultWrite = await this.store.compareAndSwap(this.#key, raw, JSON.stringify(next));
      } catch {
        return 'storage-uncertain';
      }
      if (resultWrite === 'committed') return result;
      if (resultWrite !== 'conflict') return 'storage-uncertain';
    }
    return 'contended';
  }
  #validate(s: State | undefined): Status {
    if (!s) return 'inactive';
    if (s.scope.epoch !== this.#scope.epoch) return 'stale-enrollment';
    if (!samePolicy(s.policy, this.#policy)) return 'policy-mismatch';
    if (s.status !== 'active') return 'revoked';
    if (s.revision === Number.MAX_SAFE_INTEGER) return 'corrupt';
    return 'ready';
  }

  // Explicitly called only by the authorized installation registry. A read
  // reservation cannot create/reset a missing or revoked record.
  async provision(): Promise<Status> {
    return this.#mutate((s, now) => {
      if (!s) return { result: 'ready', next: this.#initial(now, 1) };
      if (s.scope.epoch !== this.#scope.epoch && s.status === 'revoked') {
        if (s.revision === Number.MAX_SAFE_INTEGER) return { result: 'corrupt' };
        return { result: 'ready', next: this.#initial(now, s.revision + 1) };
      }
      return { result: this.#validate(s) };
    });
  }

  async reserve(operation: Parameters<ReadBudget['reserve']>[0]): Promise<boolean> {
    if (!operations.has(operation)) return false;
    // The specific operation is intentionally not stored (no access log).
    let granted = false;
    const result = await this.#mutate((s, now) => {
      granted = false;
      const status = this.#validate(s);
      if (status !== 'ready' || !s) return { result: status };
      if (now < s.blockedUntil) return { result: 'ready' };
      const credit = Math.min(
        s.policy.capacity * s.policy.refillEveryMs,
        s.creditMs + Math.max(0, now - Math.max(s.lastAt, s.blockedUntil)),
      );
      if (credit < s.policy.refillEveryMs) return { result: 'ready' };
      granted = true;
      return {
        result: 'ready',
        next: {
          ...s,
          revision: s.revision + 1,
          lastAt: now,
          creditMs: credit - s.policy.refillEveryMs,
        },
      };
    });
    // A lost acknowledgement, conflict or revoked record never authorizes an
    // SDK call, even if the quota was actually consumed.
    return result === 'ready' && granted;
  }

  // Only an independently verified internal retry hint may set an absolute
  // cooldown; SDK exceptions in the diagnostic adapter are not treated as one.
  // Late shorter feedback cannot shorten a prior cooldown or restore tokens.
  async deferUntil(deadline: number): Promise<Status> {
    if (!int(deadline, 0, maxTime)) return 'invalid';
    return this.#mutate((s, now) => {
      const status = this.#validate(s);
      if (status !== 'ready' || !s) return { result: status };
      if (deadline > now + maxDuration) return { result: 'invalid' };
      if (deadline <= now || deadline <= s.blockedUntil) return { result: 'ready' };
      return {
        result: 'ready',
        next: { ...s, revision: s.revision + 1, lastAt: now, creditMs: 0, blockedUntil: deadline },
      };
    }, true);
  }

  async revoke(): Promise<Status> {
    return this.#mutate((s, now) => {
      // An explicit revocation must not fail merely because the operator's
      // quota configuration changed. Keep the stored policy and check epoch.
      if (!s) return { result: 'inactive' };
      if (s.scope.epoch !== this.#scope.epoch) return { result: 'stale-enrollment' };
      if (s.status === 'revoked') return { result: 'revoked' };
      if (s.revision === Number.MAX_SAFE_INTEGER) return { result: 'corrupt' };
      return {
        result: 'revoked',
        next: {
          ...s,
          revision: s.revision + 1,
          status: 'revoked',
          creditMs: 0,
          lastAt: now,
          blockedUntil: now,
        },
      };
    }, true);
  }
}
