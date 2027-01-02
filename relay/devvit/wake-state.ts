// Installation-local, content-free reconciliation wake state. This is a library,
// not an app install, API route, scheduler registration or authorization system.
// Every enrollment and command must originate from verified server context and
// an authorized registry. Never deserialize public request JSON into commands.
import type { SourceKind } from './snapshot.js';

export type Enrollment = Readonly<{
  installationKey: string;
  subredditId: `t5_${string}`;
  source: SourceKind;
  // Fresh opaque registry identifier per enrollment. A revoked epoch is never
  // revived by a trigger, stale worker or later installation.
  epoch: string;
}>;
export type Policy = Readonly<{
  minimumIntervalMs: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  leaseMs: number;
}>;
export const defaultPolicy: Policy = Object.freeze({
  minimumIntervalMs: 60_000,
  initialBackoffMs: 60_000,
  maxBackoffMs: 15 * 60_000,
  leaseMs: 2 * 60_000,
});
export type Claim = Readonly<{ id: number; until: number }>;
export type Finish = Readonly<{
  type: 'finish';
  claimId: number;
  outcome: 'committed' | 'retry' | 'suspend';
  retryAfterMs?: number;
}>;
export type Command =
  Readonly<{ type: 'enroll' | 'hint' | 'claim' | 'resume' | 'revoke' }> | Finish;
type Status = 'enabled' | 'suspended' | 'revoked';
type State = Readonly<{
  version: 1;
  enrollment: Enrollment;
  revision: number;
  policy: Policy;
  status: Status;
  pending: boolean;
  lastChangeAt: number;
  nextAt: number;
  failures: number;
  claim: Claim | null;
}>;
export type Result = Readonly<{
  status:
    | 'enrolled'
    | 'marked'
    | 'coalesced'
    | 'claimed'
    | 'not-due'
    | 'finished'
    | 'suspended'
    | 'resumed'
    | 'revoked'
    | 'inactive'
    | 'stale-enrollment'
    | 'stale-claim'
    | 'invalid'
    | 'clock-regression'
    | 'policy-mismatch'
    | 'corrupt'
    | 'contended'
    | 'storage-uncertain';
  claim?: Claim;
}>;
type Decision = { result: Result; next?: State };

export interface AtomicStore {
  read(key: string): Promise<string | undefined>;
  // A conflict must mean the proposed write did not commit. Any ambiguous
  // acknowledgement must throw, and the coordinator will not return a claim.
  compareAndSwap(
    key: string,
    expected: string | undefined,
    next: string,
  ): Promise<'committed' | 'conflict'>;
}

const maxFailures = 30;
const maxTime = 4_102_444_800_000; // 2100-01-01 UTC; keep additions exact.
const maxDuration = 24 * 60 * 60_000;
const opaque = /^[A-Za-z0-9_-]{1,128}$/;
const subredditId = /^t5_[a-z0-9]{1,120}$/;
const keyPrefix = 'relay-devvit:wake:v1:';
export const wakeKeyPattern =
  /^relay-devvit:wake:v1:[A-Za-z0-9_-]{1,128}:t5_[a-z0-9]{1,120}:(queue|modmail)$/;

function obj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function exact(v: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}
function int(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
}
function validEnrollment(e: unknown): e is Enrollment {
  return (
    obj(e) &&
    typeof e.installationKey === 'string' &&
    opaque.test(e.installationKey) &&
    typeof e.subredditId === 'string' &&
    subredditId.test(e.subredditId) &&
    (e.source === 'queue' || e.source === 'modmail') &&
    typeof e.epoch === 'string' &&
    opaque.test(e.epoch)
  );
}
function canonicalEnrollment(e: Enrollment): Enrollment {
  return {
    installationKey: e.installationKey,
    subredditId: e.subredditId,
    source: e.source,
    epoch: e.epoch,
  };
}
export function wakeKey(e: Enrollment): string {
  if (!validEnrollment(e)) throw new Error('invalid enrollment');
  return keyPrefix + e.installationKey + ':' + e.subredditId + ':' + e.source;
}
function validPolicy(p: Policy): boolean {
  return (
    obj(p) &&
    int(p.minimumIntervalMs, 1, maxDuration) &&
    int(p.initialBackoffMs, p.minimumIntervalMs, maxDuration) &&
    int(p.maxBackoffMs, p.initialBackoffMs, maxDuration) &&
    int(p.leaseMs, 1, 10 * 60_000)
  );
}
function objectPolicy(v: unknown): v is Policy {
  return (
    obj(v) &&
    exact(v, ['minimumIntervalMs', 'initialBackoffMs', 'maxBackoffMs', 'leaseMs']) &&
    validPolicy(v as Policy)
  );
}
function samePolicy(a: Policy, b: Policy): boolean {
  return (
    a.minimumIntervalMs === b.minimumIntervalMs &&
    a.initialBackoffMs === b.initialBackoffMs &&
    a.maxBackoffMs === b.maxBackoffMs &&
    a.leaseMs === b.leaseMs
  );
}
function validCommand(c: Command): boolean {
  if (!obj(c)) return false;
  if (c.type === 'finish') {
    return (
      int(c.claimId, 1, Number.MAX_SAFE_INTEGER) &&
      (c.outcome === 'committed' || c.outcome === 'retry' || c.outcome === 'suspend') &&
      (c.retryAfterMs === undefined ||
        (c.outcome === 'retry' && int(c.retryAfterMs, 0, maxDuration)))
    );
  }
  return ['enroll', 'hint', 'claim', 'resume', 'revoke'].includes(c.type);
}

function parse(raw: string, key: string): State | undefined {
  // The only durable value is a bounded, versioned control record. Reject
  // rather than reset corruption. Never include stored bytes in errors.
  if (typeof raw !== 'string' || raw.length > 1500) return undefined;
  let s: unknown;
  try {
    s = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (
    !obj(s) ||
    !exact(s, [
      'version',
      'enrollment',
      'revision',
      'policy',
      'status',
      'pending',
      'lastChangeAt',
      'nextAt',
      'failures',
      'claim',
    ]) ||
    s.version !== 1 ||
    !validEnrollment(s.enrollment) ||
    !exact(s.enrollment, ['installationKey', 'subredditId', 'source', 'epoch']) ||
    wakeKey(s.enrollment) !== key ||
    !int(s.revision, 1, Number.MAX_SAFE_INTEGER) ||
    !objectPolicy(s.policy) ||
    (s.status !== 'enabled' && s.status !== 'suspended' && s.status !== 'revoked') ||
    typeof s.pending !== 'boolean' ||
    !int(s.lastChangeAt, 0, maxTime) ||
    !int(s.nextAt, 0, maxTime) ||
    s.nextAt > s.lastChangeAt + maxDuration ||
    !int(s.failures, 0, maxFailures)
  )
    return undefined;
  if (
    s.claim !== null &&
    (!obj(s.claim) ||
      !exact(s.claim, ['id', 'until']) ||
      !int(s.claim.id, 1, s.revision) ||
      !int(s.claim.until, 1, maxTime) ||
      s.claim.until > s.lastChangeAt + 10 * 60_000 ||
      s.status !== 'enabled')
  )
    return undefined;
  if (s.status !== 'enabled' && (s.pending || s.claim !== null)) return undefined;
  return s as State;
}
function initial(e: Enrollment, revision: number, now: number, p: Policy): State {
  return {
    version: 1,
    enrollment: canonicalEnrollment(e),
    revision,
    policy: { ...p },
    status: 'enabled',
    pending: true,
    lastChangeAt: now,
    nextAt: now,
    failures: 0,
    claim: null,
  };
}
function decide(s: State | undefined, e: Enrollment, c: Command, now: number, p: Policy): Decision {
  const result = (status: Result['status'], next?: State, claim?: Claim): Decision => ({
    result: { status, ...(claim === undefined ? {} : { claim }) },
    ...(next === undefined ? {} : { next }),
  });
  if (!s)
    return c.type === 'enroll' ? result('enrolled', initial(e, 1, now, p)) : result('inactive');
  if (now < s.lastChangeAt) {
    // A delayed hint is safe to coalesce at the last committed time, and an
    // explicit revocation can only reduce access. Neither may shorten a
    // cooldown or lease. Time-sensitive claims/resumes remain fail-closed.
    if (c.type === 'hint' || c.type === 'revoke') now = s.lastChangeAt;
    else return result('clock-regression');
  }
  const same = s.enrollment.epoch === e.epoch;
  // One registry-approved new epoch may replace a revoked record. A stale
  // enrollment cannot reclaim an enabled/suspended scope.
  if (!same && c.type === 'enroll' && s.status === 'revoked') {
    if (s.revision === Number.MAX_SAFE_INTEGER) return result('corrupt');
    return result('enrolled', initial(e, s.revision + 1, now, p));
  }
  if (!same) return result('stale-enrollment');
  if (s.revision === Number.MAX_SAFE_INTEGER) return result('corrupt');
  function next(fields: Partial<State>): State {
    return { ...s!, ...fields, revision: s!.revision + 1, lastChangeAt: now };
  }
  if (c.type === 'revoke') {
    if (s.status === 'revoked') return result('revoked');
    return result(
      'revoked',
      next({ status: 'revoked', pending: false, claim: null, nextAt: now, failures: 0 }),
    );
  }
  if (!samePolicy(s.policy, p)) return result('policy-mismatch');
  if (c.type === 'enroll') return result(s.status === 'enabled' ? 'coalesced' : 'inactive');
  if (c.type === 'resume') {
    if (s.status !== 'suspended') return result('inactive');
    return result(
      'resumed',
      next({ status: 'enabled', pending: true, claim: null, nextAt: now, failures: 0 }),
    );
  }
  if (s.status !== 'enabled') return result('inactive');
  if (c.type === 'hint') {
    if (s.pending) return result('coalesced');
    // Never shorten an existing cooldown. A hint received during a claim
    // marks pending again so a successful older claim cannot erase it.
    return result('marked', next({ pending: true }));
  }
  if (c.type === 'claim') {
    if (now < s.nextAt || (s.claim && now < s.claim.until) || (!s.pending && s.claim === null))
      return result('not-due');
    const claim = { id: s.revision + 1, until: now + p.leaseMs };
    return result('claimed', next({ claim, pending: false }), claim);
  }
  if (c.type === 'finish') {
    if (!s.claim || s.claim.id !== c.claimId || now >= s.claim.until) return result('stale-claim');
    if (c.outcome === 'suspend') {
      return result(
        'suspended',
        next({ status: 'suspended', pending: false, claim: null, nextAt: now }),
      );
    }
    if (c.outcome === 'committed') {
      // Only call with committed after an independently authorized and durable
      // reconciliation result. The diagnostic SDK observation is NEVER enough.
      return result(
        'finished',
        next({ claim: null, failures: 0, nextAt: now + p.minimumIntervalMs }),
      );
    }
    const failures = Math.min(maxFailures, s.failures + 1);
    const backoff = Math.min(p.maxBackoffMs, p.initialBackoffMs * 2 ** (failures - 1));
    const delay = Math.max(backoff, c.retryAfterMs ?? 0);
    return result('finished', next({ claim: null, pending: true, failures, nextAt: now + delay }));
  }
  return result('invalid');
}

export class WakeCoordinator {
  #policy: Policy;
  constructor(
    private readonly store: AtomicStore,
    policy: Policy = defaultPolicy,
  ) {
    if (!validPolicy(policy)) throw new Error('invalid wake policy');
    this.#policy = {
      minimumIntervalMs: policy.minimumIntervalMs,
      initialBackoffMs: policy.initialBackoffMs,
      maxBackoffMs: policy.maxBackoffMs,
      leaseMs: policy.leaseMs,
    };
  }

  // A timestamp and command come from internal server code only. No externally
  // supplied timestamps. A production port must verify server clock skew and
  // durable registry/lifecycle before using this lease for real work.
  async apply(enrollment: Enrollment, command: Command, now: number): Promise<Result> {
    if (
      !validEnrollment(enrollment) ||
      !validCommand(command) ||
      !int(now, 0, maxTime - maxDuration)
    )
      return { status: 'invalid' };
    const e = canonicalEnrollment(enrollment);
    const c = { ...command };
    const key = wakeKey(e);
    // Bounded contention: a scheduler/trigger may retry a known conflict during
    // its next normal run. Never loop on an ambiguous storage result.
    for (let attempt = 0; attempt < 5; attempt++) {
      let raw: string | undefined;
      try {
        raw = await this.store.read(key);
      } catch {
        return { status: 'storage-uncertain' };
      }
      const state = raw === undefined ? undefined : parse(raw, key);
      if (raw !== undefined && !state) return { status: 'corrupt' };
      const { result, next } = decide(state, e, c, now, this.#policy);
      if (next === undefined) return result;
      let written: 'committed' | 'conflict';
      try {
        written = await this.store.compareAndSwap(key, raw, JSON.stringify(next));
      } catch {
        return { status: 'storage-uncertain' };
      }
      if (written === 'committed') return result; // exactly one acknowledged lease owner
      if (written !== 'conflict') return { status: 'storage-uncertain' };
    }
    return { status: 'contended' };
  }
}
