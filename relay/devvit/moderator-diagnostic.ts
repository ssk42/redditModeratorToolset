// Read-only, server-side permission and diagnostics contract. No client route,
// app registration or user notification is included. All context/installation
// values must come from verified Devvit execution context and registry.
import type { context } from '@devvit/web/server';
import {
  inspectInstalledSource,
  type InstalledReddit,
  type Installation,
  type Bounds,
  type SourceKind,
  defaultBounds,
} from './snapshot.js';

export type DiagnosticInstallation = Installation & { appSlug: string };
export type ModeratorContext = Pick<
  typeof context,
  'appSlug' | 'subredditId' | 'subredditName' | 'userId'
>;
export type ReadBudget = {
  reserve(
    operation:
      | 'community'
      | 'queue-page'
      | 'modmail-page'
      | 'current-user'
      | 'current-user-details'
      | 'moderator-page'
      | 'moderator-user-data'
      | 'modmail-conversation'
      | 'queue-post-detail',
  ): Promise<boolean>;
};
type ModeratorListing = {
  readonly children: readonly unknown[];
  readonly hasMore: boolean;
  readonly pageSize: number;
  limit: number;
  [Symbol.asyncIterator](): AsyncIterator<unknown>;
};
type ModeratorCommunity = Awaited<ReturnType<InstalledReddit['getCurrentSubreddit']>> & {
  getModerators(options: { username: string; pageSize: number }): ModeratorListing;
};
export type ModeratorSDK = Omit<InstalledReddit, 'getCurrentSubreddit'> & {
  getCurrentSubreddit(): Promise<ModeratorCommunity>;
  getUserById(id: `t2_${string}`): Promise<{ id: string; username: string } | undefined>;
};
export type ModeratorResult = Readonly<{ status: 'allowed' | 'denied' | 'unavailable' }>;
export type DiagnosticResult = Readonly<
  | { status: 'sample-count'; source: SourceKind; advertisedCount: number; complete: false }
  | { status: 'denied' | 'unavailable'; source: SourceKind; complete: false }
>;

const opaque = /^[A-Za-z0-9_-]{1,128}$/;
const userId = /^t2_[a-z0-9]{1,120}$/;
const subredditId = /^t5_[a-z0-9]{1,120}$/;
const subredditName = /^[A-Za-z0-9_]{1,64}$/;
const username = /^[A-Za-z0-9_-]{1,64}$/;
const knownPermissions = new Set([
  'all',
  'wiki',
  'posts',
  'access',
  'mail',
  'config',
  'flair',
  'chat_operator',
  'chat_config',
  'channels',
  'community_chat',
]);
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function verifiedMatch(
  c: ModeratorContext,
  i: DiagnosticInstallation,
  source: SourceKind,
): boolean {
  return (
    !!c &&
    !!i &&
    (source === 'queue' || source === 'modmail') &&
    typeof i.installationKey === 'string' &&
    opaque.test(i.installationKey) &&
    typeof i.appSlug === 'string' &&
    opaque.test(i.appSlug) &&
    c.appSlug === i.appSlug &&
    typeof i.subredditId === 'string' &&
    subredditId.test(i.subredditId) &&
    c.subredditId === i.subredditId &&
    typeof i.subredditName === 'string' &&
    subredditName.test(i.subredditName) &&
    typeof c.subredditName === 'string' &&
    subredditName.test(c.subredditName) &&
    c.subredditName.toLowerCase() === i.subredditName.toLowerCase() &&
    typeof c.userId === 'string' &&
    userId.test(c.userId)
  );
}

export async function checkModerator(
  trustedContext: ModeratorContext,
  authorizedInstallation: DiagnosticInstallation,
  source: SourceKind,
  sdk: ModeratorSDK,
  budget: ReadBudget,
  signal?: AbortSignal,
): Promise<ModeratorResult> {
  if (!verifiedMatch(trustedContext, authorizedInstallation, source)) return { status: 'denied' };
  const c = {
    appSlug: trustedContext.appSlug,
    subredditId: trustedContext.subredditId,
    subredditName: trustedContext.subredditName,
    userId: trustedContext.userId!,
  };
  const i = {
    installationKey: authorizedInstallation.installationKey,
    appSlug: authorizedInstallation.appSlug,
    subredditId: authorizedInstallation.subredditId,
    subredditName: authorizedInstallation.subredditName,
  };
  async function reserve(op: Parameters<ReadBudget['reserve']>[0]) {
    return !signal?.aborted && (await budget.reserve(op)) === true && !signal?.aborted;
  }
  try {
    if (!(await reserve('community'))) return { status: 'unavailable' };
    const subreddit = await sdk.getCurrentSubreddit();
    if (signal?.aborted) return { status: 'unavailable' };
    if (
      !subreddit ||
      subreddit.id !== i.subredditId ||
      typeof subreddit.name !== 'string' ||
      subreddit.name.toLowerCase() !== i.subredditName.toLowerCase()
    )
      return { status: 'denied' };
    // getUserById can resolve the username and then read user data if the
    // request context lacks a username. Reserve both possible RPCs.
    if (!(await reserve('current-user')) || !(await reserve('current-user-details')))
      return { status: 'unavailable' };
    const user = await sdk.getUserById(c.userId);
    if (signal?.aborted) return { status: 'unavailable' };
    if (
      !user ||
      user.id !== c.userId ||
      typeof user.username !== 'string' ||
      !username.test(user.username)
    )
      return { status: 'denied' };

    // Target the verified current user by username and check returned ID, not
    // just name or the User.isModerator flag (which is not community-specific).
    // The pinned SDK fetches user data in addition to AboutWhere for nonempty
    // moderator listings; reserve both explicit expected calls conservatively.
    if (!(await reserve('moderator-page')) || !(await reserve('moderator-user-data')))
      return { status: 'unavailable' };
    const listing = subreddit.getModerators({ username: user.username, pageSize: 2 });
    if (
      !listing ||
      listing.pageSize !== 2 ||
      !Array.isArray(listing.children) ||
      listing.children.length !== 0 ||
      listing.hasMore !== true
    )
      return { status: 'unavailable' };
    listing.limit = 2;
    const iterator = listing[Symbol.asyncIterator]();
    try {
      const first = await iterator.next();
      if (signal?.aborted) return { status: 'unavailable' };
      const loaded = Number(listing.children.length);
      if (first.done) return { status: listing.hasMore || loaded !== 0 ? 'unavailable' : 'denied' };
      // This targeted lookup must return one terminal row. Never fetch another
      // page of moderator identities or accept an ambiguous/mismatched match.
      if (listing.hasMore || loaded !== 1 || first.value !== listing.children[0])
        return { status: 'unavailable' };
      const row = first.value;
      if (
        !record(row) ||
        row.id !== c.userId ||
        typeof row.username !== 'string' ||
        row.username.toLowerCase() !== user.username.toLowerCase() ||
        !record(row.moderatorInfo)
      )
        return { status: 'denied' };
      const permissions = row.moderatorInfo.modPermissions;
      if (
        !Array.isArray(permissions) ||
        permissions.length > knownPermissions.size ||
        permissions.some((p) => typeof p !== 'string' || !knownPermissions.has(p))
      )
        return { status: 'unavailable' };
      // Official Reddit help: posts/comments grants queue access; mail grants
      // modmail access. Full moderator permissions grant both.
      const required = source === 'queue' ? 'posts' : 'mail';
      return {
        status:
          permissions.includes('all') || permissions.includes(required) ? 'allowed' : 'denied',
      };
    } finally {
      try {
        await iterator.return?.();
      } catch {
        /* no further reads */
      }
    }
  } catch {
    // Neither owner information nor raw SDK errors leave the permission gate.
    return { status: 'unavailable' };
  }
}

export async function diagnoseForModerator(
  trustedContext: ModeratorContext,
  authorizedInstallation: DiagnosticInstallation,
  source: SourceKind,
  sdk: ModeratorSDK,
  budget: ReadBudget,
  bounds: Bounds = defaultBounds,
  signal?: AbortSignal,
): Promise<DiagnosticResult> {
  const c = {
    appSlug: trustedContext?.appSlug,
    subredditId: trustedContext?.subredditId,
    subredditName: trustedContext?.subredditName,
    userId: trustedContext?.userId,
  };
  if (!authorizedInstallation) return { status: 'denied', source, complete: false };
  const i = {
    installationKey: authorizedInstallation.installationKey,
    appSlug: authorizedInstallation.appSlug,
    subredditId: authorizedInstallation.subredditId,
    subredditName: authorizedInstallation.subredditName,
  };
  const before = await checkModerator(c, i, source, sdk, budget, signal);
  if (before.status !== 'allowed') return { status: before.status, source, complete: false };
  const observation = await inspectInstalledSource(source, i, sdk, budget, bounds, signal);
  if (observation.status !== 'advertised-exhausted')
    return { status: 'unavailable', source, complete: false };
  // Re-check current permission immediately before returning even an aggregate.
  // This is not a durable grant, nor an atomic Reddit authorization transaction.
  const after = await checkModerator(c, i, source, sdk, budget, signal);
  if (after.status !== 'allowed') return { status: after.status, source, complete: false };
  return {
    status: 'sample-count',
    source,
    advertisedCount: observation.observedCount,
    complete: false,
  };
}
