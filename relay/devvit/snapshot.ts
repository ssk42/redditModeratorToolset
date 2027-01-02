// Offline Devvit SDK contract. No endpoint, installation, external transport,
// credentials, persistent Reddit content, or permission grant is provided here.
export type SourceKind = 'queue' | 'modmail';
export type Installation = {
  installationKey: string;
  subredditId: `t5_${string}`;
  subredditName: string;
};
export type Budget = {
  // A coordinator must supply a shared per-installation/app budget. The fixture
  // counts each explicit SDK read; platform-internal requests are unverified.
  reserve(operation: 'community' | 'queue-page' | 'modmail-page'): Promise<boolean>;
};
export type Bounds = Readonly<{ pageSize: number; maxPages: number; maxItems: number }>;
export const defaultBounds: Bounds = Object.freeze({ pageSize: 50, maxPages: 10, maxItems: 500 });

type Listing = {
  pageSize: number;
  limit: number;
  children: readonly unknown[];
  readonly hasMore: boolean;
  [Symbol.asyncIterator](): AsyncIterator<unknown>;
};
type Community = {
  id: string;
  name: string;
  getModQueue(options: { type: 'all'; pageSize: number }): Listing;
};
export type InstalledReddit = {
  getCurrentSubreddit(): Promise<Community>;
  modMail: {
    getConversations(options: {
      subreddits: string[];
      state: 'inbox';
      sort: 'recent';
      limit: number;
      after?: string;
    }): Promise<unknown>;
  };
};

export type Item = Readonly<{ id: string; reportReasons: readonly string[] }>;
type Cause =
  | 'invalid-context'
  | 'scope-mismatch'
  | 'budget'
  | 'cancelled'
  | 'sdk-error'
  | 'malformed'
  | 'item-cap'
  | 'page-cap'
  | 'nonterminal'
  | 'duplicate';
type Failure = Readonly<{
  source: SourceKind;
  status: 'incomplete';
  cause: Cause;
  complete: false;
  pages: number;
  observedCount: number;
}>;
type Exhausted = Readonly<{
  source: SourceKind;
  status: 'advertised-exhausted';
  // Deliberately false even at apparent exhaustion. A registered installation,
  // permission checks, real pagination/cap validation and policy approval are
  // required before adapting this to the Go complete-snapshot planner.
  complete: false;
  pages: number;
  observedCount: number;
  // Ephemeral, server-side only. Do not persist/log/transmit report reasons.
  items: readonly Item[];
}>;
export type Observation = Failure | Exhausted;

const opaque = /^[A-Za-z0-9_-]{1,128}$/;
const communityID = /^t5_[a-z0-9]{1,120}$/;
const communityName = /^[A-Za-z0-9_]{1,64}$/;
const queueID = /^t[13]_[a-z0-9]{1,120}$/;
const conversationID = /^[a-z0-9]{1,120}$/;
const encoder = new TextEncoder();
const maxReasons = 128;
const maxReasonBytes = 1024;
const maxTotalReasonBytes = 8 << 20;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function validInstallation(value: Installation): boolean {
  return (
    record(value) &&
    typeof value.installationKey === 'string' &&
    opaque.test(value.installationKey) &&
    typeof value.subredditId === 'string' &&
    communityID.test(value.subredditId) &&
    typeof value.subredditName === 'string' &&
    communityName.test(value.subredditName)
  );
}
function validBounds(b: Bounds): boolean {
  return (
    record(b) &&
    Number.isSafeInteger(b.pageSize) &&
    b.pageSize >= 1 &&
    b.pageSize <= 100 &&
    Number.isSafeInteger(b.maxPages) &&
    b.maxPages >= 1 &&
    b.maxPages <= 20 &&
    Number.isSafeInteger(b.maxItems) &&
    b.maxItems >= 1 &&
    b.maxItems <= 1000
  );
}
function validReason(reason: unknown): reason is string {
  return (
    typeof reason === 'string' &&
    reason.trim() !== '' &&
    !reason.includes('\0') &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(reason) &&
    encoder.encode(reason).length <= maxReasonBytes
  );
}
class ObservationError extends Error {
  constructor(readonly causeCode: Cause) {
    super(causeCode);
  }
}
function fail(cause: Cause): never {
  throw new ObservationError(cause);
}

class ReadSession {
  pages = 0;
  readonly items: Item[] = [];
  readonly seen = new Set<string>();
  #reasonBytes = 0;

  constructor(
    readonly source: SourceKind,
    readonly installation: Installation,
    readonly budget: Budget,
    readonly bounds: Bounds,
    readonly signal?: AbortSignal,
  ) {}

  checkCancellation() {
    if (this.signal?.aborted) fail('cancelled');
  }

  async reserve(operation: 'community' | 'queue-page' | 'modmail-page') {
    this.checkCancellation();
    if (operation !== 'community' && this.pages >= this.bounds.maxPages) fail('page-cap');
    if ((await this.budget.reserve(operation)) !== true) fail('budget');
    this.checkCancellation();
    if (operation !== 'community') this.pages++;
  }

  async community(reddit: InstalledReddit): Promise<Community> {
    await this.reserve('community');
    // Use the installation's current subreddit, not an arbitrary payload ID.
    const sub = await reddit.getCurrentSubreddit();
    this.checkCancellation();
    if (!record(sub) || typeof sub.id !== 'string' || typeof sub.name !== 'string')
      fail('malformed');
    if (
      sub.id !== this.installation.subredditId ||
      sub.name.toLowerCase() !== this.installation.subredditName.toLowerCase()
    )
      fail('scope-mismatch');
    return sub;
  }

  push(id: string, reasons: readonly string[]) {
    if (this.seen.has(id)) fail('duplicate');
    if (this.items.length >= this.bounds.maxItems) fail('item-cap');
    const count = reasons.reduce((sum, reason) => sum + encoder.encode(reason).length, 0);
    this.#reasonBytes += count;
    if (this.#reasonBytes > maxTotalReasonBytes) fail('malformed');
    this.seen.add(id);
    this.items.push(Object.freeze({ id, reportReasons: Object.freeze([...reasons]) }));
  }

  result(): Exhausted {
    this.checkCancellation();
    return Object.freeze({
      source: this.source,
      status: 'advertised-exhausted',
      complete: false,
      pages: this.pages,
      observedCount: this.items.length,
      items: Object.freeze([...this.items]),
    });
  }
  failure(cause: Cause): Failure {
    // Do not return partial item IDs, report text or SDK errors.
    return Object.freeze({
      source: this.source,
      status: 'incomplete',
      cause,
      complete: false,
      pages: this.pages,
      observedCount: this.items.length,
    });
  }
}

function queueItem(s: ReadSession, value: unknown) {
  if (!record(value) || typeof value.id !== 'string' || !queueID.test(value.id)) fail('malformed');
  if (value.subredditId !== s.installation.subredditId) fail('scope-mismatch');
  const user = value.userReportReasons;
  const mod = value.modReports;
  if (!Array.isArray(user) || !Array.isArray(mod) || user.length + mod.length > maxReasons)
    fail('malformed');
  const reasons: string[] = [];
  for (const reason of user) {
    if (!validReason(reason)) fail('malformed');
    reasons.push(reason);
  }
  for (const report of mod) {
    // Only the reason is needed by the planner. Never read author identities.
    if (!record(report) || !validReason(report.reason)) fail('malformed');
    reasons.push(report.reason);
  }
  s.push(value.id, reasons);
}

async function queue(s: ReadSession, reddit: InstalledReddit): Promise<Exhausted> {
  const sub = await s.community(reddit);
  // Omitting options.limit is important in @devvit/reddit 0.15.9:
  // Subreddit.aboutLocation spreads those options after the fetch page limit.
  // Set the Listing's public item limit *after* creation instead. Avoid .all()
  // and .get(), which may loop on empty pages that advertise another cursor.
  const listing = sub.getModQueue({ type: 'all', pageSize: s.bounds.pageSize });
  if (
    !record(listing) ||
    !Array.isArray(listing.children) ||
    listing.children.length !== 0 ||
    listing.hasMore !== true ||
    listing.pageSize !== s.bounds.pageSize
  )
    fail('malformed');
  listing.limit = s.bounds.maxItems + 1;
  const it = listing[Symbol.asyncIterator]();
  let exhausted = false;
  try {
    for (;;) {
      s.checkCancellation();
      const before = listing.children.length;
      const index = s.items.length;
      if (typeof listing.hasMore !== 'boolean' || before < index) fail('malformed');
      if (index === before && !listing.hasMore) {
        exhausted = true;
        return s.result();
      }
      if (index >= s.bounds.maxItems) fail('item-cap');
      // The verified SDK iterator loads exactly one page when its buffer has
      // been consumed. Do not count each already-buffered item as another read.
      if (index === before) await s.reserve('queue-page');
      const next = await it.next();
      s.checkCancellation();
      const after = listing.children.length;
      if (
        after < before ||
        after - before > s.bounds.pageSize ||
        (index < before && after !== before)
      )
        fail('malformed');
      if (next.done) {
        if (listing.hasMore || index !== after) fail('nonterminal');
        exhausted = true;
        return s.result();
      }
      if (index >= after || next.value !== listing.children[index]) fail('malformed');
      queueItem(s, next.value);
    }
  } finally {
    // The SDK's async generator return() does not fetch any further page.
    // Do not let cleanup errors escape the sanitized observation boundary.
    if (!exhausted && typeof it.return === 'function') {
      try {
        await it.return();
      } catch {
        /* preserve original failure */
      }
    }
  }
}

// The public SDK declares subreddit, but 0.15.9's runtime transform spreads
// the RPC conversation and retains owner. Verify every supplied owner shape.
export function matchModmailOwner(
  item: unknown,
  expected: string,
): 'match' | 'scope-mismatch' | 'malformed' {
  if (!record(item)) return 'malformed';
  const typedOwner = item.subreddit,
    rpcOwner = item.owner;
  if (typedOwner === undefined && rpcOwner === undefined) return 'malformed';
  if (typedOwner !== undefined) {
    if (!record(typedOwner) || typeof typedOwner.id !== 'string') return 'malformed';
    if (typedOwner.id !== expected) return 'scope-mismatch';
  }
  if (rpcOwner !== undefined) {
    if (
      !record(rpcOwner) ||
      typeof rpcOwner.id !== 'string' ||
      (rpcOwner.type !== undefined && rpcOwner.type !== 'subreddit')
    )
      return 'malformed';
    if (rpcOwner.id !== expected) return 'scope-mismatch';
  }
  return 'match';
}

async function modmail(s: ReadSession, reddit: InstalledReddit): Promise<Exhausted> {
  const sub = await s.community(reddit);
  let after: string | undefined;
  for (;;) {
    await s.reserve('modmail-page');
    const response = await reddit.modMail.getConversations({
      subreddits: [sub.name],
      state: 'inbox',
      sort: 'recent',
      limit: s.bounds.pageSize,
      ...(after === undefined ? {} : { after }),
    });
    s.checkCancellation();
    if (
      !record(response) ||
      !Array.isArray(response.conversationIds) ||
      !record(response.conversations) ||
      response.conversationIds.length > s.bounds.pageSize
    )
      fail('malformed');
    const ids: unknown[] = response.conversationIds;
    const conversations = response.conversations;
    // Do not read unrelated extra conversation objects or any message bodies.
    if (Object.keys(conversations).length !== ids.length) fail('malformed');
    if (ids.length === 0) return s.result();
    for (const id of ids) {
      if (typeof id !== 'string' || !conversationID.test(id) || !Object.hasOwn(conversations, id))
        fail('malformed');
      const item = conversations[id];
      if (!record(item) || item.id !== id) fail('malformed');
      const owner = matchModmailOwner(item, s.installation.subredditId);
      if (owner !== 'match') fail(owner);
      s.push(id, []);
    }
    // The SDK's response has no explicit continuation token. Its request
    // contract offers "after" by conversation ID. Never assume a short page
    // means exhaustion. Require a terminal empty page, still only diagnostic.
    after = s.items[s.items.length - 1].id;
  }
}

export async function inspectInstalledSource(
  source: SourceKind,
  trustedInstallation: Installation,
  reddit: InstalledReddit,
  budget: Budget,
  bounds: Bounds = defaultBounds,
  signal?: AbortSignal,
): Promise<Observation> {
  const session = new ReadSession(source, trustedInstallation, budget, bounds, signal);
  try {
    if (
      (source !== 'queue' && source !== 'modmail') ||
      !validInstallation(trustedInstallation) ||
      !validBounds(bounds) ||
      !record(budget) ||
      typeof budget.reserve !== 'function'
    )
      fail('invalid-context');
    return await (source === 'queue' ? queue(session, reddit) : modmail(session, reddit));
  } catch (error) {
    return session.failure(
      error instanceof ObservationError
        ? error.causeCode
        : signal?.aborted
          ? 'cancelled'
          : 'sdk-error',
    );
  }
}
