// A deliberately narrow, read-only acceptance probe. Not a reconciliation
// snapshot, native endpoint, or authorization to inspect a real community.
import {
  checkModerator,
  type DiagnosticInstallation,
  type ModeratorContext,
  type ModeratorSDK,
  type ReadBudget,
} from './moderator-diagnostic.js';
import {
  inspectInstalledSource,
  matchModmailOwner,
  type Bounds,
  type SourceKind,
} from './snapshot.js';

export const queueTitle = 'Moderator Toolset QA: queue fixture';
export const queueBody = 'Synthetic queue fixture for private acceptance testing.';
export const mailSubject = 'Moderator Toolset QA: mail fixture';
export const mailBody = 'Synthetic modmail fixture for private acceptance testing.';

export type PrivateFixture = Readonly<
  DiagnosticInstallation & {
    enabled: true;
    epoch: string;
    queuePostId: `t3_${string}`;
    mailConversationId: string;
  }
>;
type PrivateCommunity = Awaited<ReturnType<ModeratorSDK['getCurrentSubreddit']>> & {
  readonly type: string;
};
export type PlaytestSDK = Omit<ModeratorSDK, 'getCurrentSubreddit' | 'modMail'> & {
  getCurrentSubreddit(): Promise<PrivateCommunity>;
  getPostById(id: `t3_${string}`): Promise<unknown>;
  modMail: ModeratorSDK['modMail'] & {
    getConversation(options: { conversationId: string; markRead: false }): Promise<unknown>;
  };
};

export type PlaytestResult = Readonly<{
  source: SourceKind;
  status: 'not-configured' | 'denied' | 'unavailable' | 'verified';
  // Even when the seed is found, SDK pagination may have dropped rows.
  complete: false;
}>;

const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const fields = [
  'enabled',
  'appSlug',
  'installationKey',
  'epoch',
  'subredditId',
  'subredditName',
  'queuePostId',
  'mailConversationId',
] as const;
const base36 = /^[a-z0-9]{1,120}$/;
const appSlug = /^[a-z][a-z0-9-]{2,19}$/;
const opaque = /^[A-Za-z0-9_-]{1,128}$/;
const subredditId = /^t5_[a-z0-9]{1,120}$/;
const subredditName = /^[A-Za-z0-9_]{1,64}$/;
const postId = /^t3_[a-z0-9]{1,120}$/;
const userId = /^t2_[a-z0-9]{1,120}$/;

export function parsePrivateFixture(v: unknown): PrivateFixture | undefined {
  if (
    !record(v) ||
    Object.keys(v).length !== fields.length ||
    !fields.every((k) => Object.hasOwn(v, k)) ||
    v.enabled !== true ||
    typeof v.appSlug !== 'string' ||
    !appSlug.test(v.appSlug) ||
    typeof v.installationKey !== 'string' ||
    !opaque.test(v.installationKey) ||
    typeof v.epoch !== 'string' ||
    !opaque.test(v.epoch) ||
    typeof v.subredditId !== 'string' ||
    !subredditId.test(v.subredditId) ||
    typeof v.subredditName !== 'string' ||
    !subredditName.test(v.subredditName) ||
    typeof v.queuePostId !== 'string' ||
    !postId.test(v.queuePostId) ||
    typeof v.mailConversationId !== 'string' ||
    !base36.test(v.mailConversationId)
  )
    return undefined;
  // Snapshot the exact independently configured fields before any await.
  return Object.freeze({
    enabled: true,
    appSlug: v.appSlug,
    installationKey: v.installationKey,
    epoch: v.epoch,
    subredditId: v.subredditId as `t5_${string}`,
    subredditName: v.subredditName,
    queuePostId: v.queuePostId as `t3_${string}`,
    mailConversationId: v.mailConversationId,
  });
}

export function matchesPrivateInstallation(
  c: Omit<ModeratorContext, 'userId'>,
  fixture: PrivateFixture,
): boolean {
  return (
    !!c &&
    c.appSlug === fixture.appSlug &&
    c.subredditId === fixture.subredditId &&
    typeof c.subredditName === 'string' &&
    c.subredditName.toLowerCase() === fixture.subredditName.toLowerCase()
  );
}

export function matchesPrivateContext(c: ModeratorContext, fixture: PrivateFixture): boolean {
  return (
    matchesPrivateInstallation(c, fixture) && typeof c.userId === 'string' && userId.test(c.userId)
  );
}

export function privateCommunity(sub: unknown, i: PrivateFixture): sub is PrivateCommunity {
  return (
    record(sub) &&
    sub.id === i.subredditId &&
    typeof sub.name === 'string' &&
    sub.name.toLowerCase() === i.subredditName.toLowerCase() &&
    sub.type === 'private'
  );
}

function verifiedQueuePost(post: unknown, fixture: PrivateFixture): boolean {
  return (
    record(post) &&
    post.id === fixture.queuePostId &&
    post.subredditId === fixture.subredditId &&
    typeof post.subredditName === 'string' &&
    post.subredditName.toLowerCase() === fixture.subredditName.toLowerCase() &&
    post.title === queueTitle &&
    post.body === queueBody
  );
}

function verifiedMailConversation(response: unknown, fixture: PrivateFixture): boolean {
  if (!record(response) || !record(response.conversation)) return false;
  const c = response.conversation;
  if (
    c.id !== fixture.mailConversationId ||
    matchModmailOwner(c, fixture.subredditId) !== 'match' ||
    c.subject !== mailSubject ||
    c.conversationType !== 'sr_user' ||
    (c.state !== 'New' && c.state !== 'InProgress') ||
    c.isAuto !== false ||
    c.isInternal !== false ||
    !record(c.messages) ||
    !Array.isArray(c.objIds) ||
    c.objIds.length !== 1
  )
    return false;
  // Runtime SDK preserves objIds but drops any missing referenced messages.
  // Check the exact reference as well as the mapped message, never HTML.
  const ref = c.objIds[0];
  if (
    !record(ref) ||
    ref.key !== 'messages' ||
    typeof ref.id !== 'string' ||
    !base36.test(ref.id) ||
    Object.keys(c.messages).length !== 1 ||
    !Object.hasOwn(c.messages, ref.id)
  )
    return false;
  const m = c.messages[ref.id];
  return (
    record(m) &&
    m.id === ref.id &&
    m.bodyMarkdown === mailBody &&
    m.isInternal === false &&
    record(m.author) &&
    m.author.isMod === false &&
    m.author.isParticipant === true &&
    m.author.isAdmin !== true &&
    m.author.isDeleted !== true &&
    m.author.isHidden !== true &&
    (m.participatingAs === undefined || m.participatingAs === 'participant_user')
  );
}

// One deliberately tiny fixture dataset. A missing seed or unexpected row can
// never be called an empty inbox. We do not read details of unrelated rows.
const fixtureBounds: Bounds = Object.freeze({ pageSize: 2, maxPages: 2, maxItems: 2 });

export async function verifyPrivateFixture(
  source: SourceKind,
  trustedContext: ModeratorContext,
  configuration: unknown,
  sdk: PlaytestSDK,
  budget: ReadBudget,
  signal?: AbortSignal,
): Promise<PlaytestResult> {
  const result = (status: PlaytestResult['status']): PlaytestResult =>
    Object.freeze({ source, status, complete: false });
  try {
    const fixture = parsePrivateFixture(configuration);
    if (!fixture) return result('not-configured');
    const c = {
      appSlug: trustedContext?.appSlug,
      subredditId: trustedContext?.subredditId,
      subredditName: trustedContext?.subredditName,
      userId: trustedContext?.userId,
    };
    if ((source !== 'queue' && source !== 'modmail') || !matchesPrivateContext(c, fixture))
      return result('denied');
    // Every community read (before, during and after the source check) must
    // confirm the exact dedicated installation is still private.
    const restricted: ModeratorSDK = {
      async getCurrentSubreddit() {
        const sub = await sdk.getCurrentSubreddit();
        if (!privateCommunity(sub, fixture)) throw new Error('not private pilot scope');
        return sub;
      },
      getUserById: (id) => sdk.getUserById(id),
      modMail: { getConversations: (opts) => sdk.modMail.getConversations(opts) },
    };
    const before = await checkModerator(c, fixture, source, restricted, budget, signal);
    if (before.status !== 'allowed') return result(before.status);
    const observation = await inspectInstalledSource(
      source,
      fixture,
      restricted,
      budget,
      fixtureBounds,
      signal,
    );
    const expectedId = source === 'queue' ? fixture.queuePostId : fixture.mailConversationId;
    if (
      observation.status !== 'advertised-exhausted' ||
      observation.items.length !== 1 ||
      observation.items[0].id !== expectedId
    )
      return result('unavailable');
    if (
      signal?.aborted ||
      (await budget.reserve(source === 'queue' ? 'queue-post-detail' : 'modmail-conversation')) !==
        true ||
      signal?.aborted
    )
      return result('unavailable');

    // A separately fetched, correctly scoped marker proves the known fixture
    // was opened. We never echo even the known content from a response.
    const verified =
      source === 'queue'
        ? verifiedQueuePost(await sdk.getPostById(fixture.queuePostId), fixture)
        : verifiedMailConversation(
            await sdk.modMail.getConversation({
              conversationId: fixture.mailConversationId,
              markRead: false,
            }),
            fixture,
          );
    if (!verified || signal?.aborted) return result('unavailable');
    const after = await checkModerator(c, fixture, source, restricted, budget, signal);
    if (after.status !== 'allowed') return result(after.status);
    return signal?.aborted ? result('unavailable') : result('verified');
  } catch {
    // SDK errors and config values are never logged or returned.
    return result('unavailable');
  }
}
