import type { UiResponse } from '@devvit/web/shared';
import {
  parsePrivateFixture,
  matchesPrivateContext,
  matchesPrivateInstallation,
  privateCommunity,
  verifyPrivateFixture,
  queueTitle,
  queueBody,
  mailSubject,
  mailBody,
  type PrivateFixture,
  type PlaytestSDK,
  type PlaytestResult,
} from './private-playtest.js';
import type { ModeratorContext, ReadBudget } from './moderator-diagnostic.js';
import type { SourceKind } from './snapshot.js';

export const queuePath = '/internal/menu/private-queue-fixture';
export const mailPath = '/internal/menu/private-mail-fixture';
export const installPath = '/internal/triggers/private-fixture-install';
export const previewName = 'privateFixturePreview';
export const closePath = '/internal/form/private-fixture-close';
export const pilotBudgetPolicy = Object.freeze({ capacity: 32, refillEveryMs: 60_000 });
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
type ProvisionableBudget = ReadBudget & { provision(): Promise<string> };
type BudgetFactory = (fixture: PrivateFixture) => ProvisionableBudget;

export const playtestUiResponse = (
  source: SourceKind,
  status: PlaytestResult['status'],
): UiResponse => {
  const label = source === 'queue' ? 'Queue' : 'Modmail';
  switch (status) {
    case 'verified':
      // Show the known synthetic marker, not any text or ID returned by Reddit.
      // The form's sole submit action is a no-op close; it cannot mutate or
      // mark mail read. These constant values are enabled only after proof.
      return {
        showForm: {
          name: previewName,
          form: {
            title: label + ' fixture verified',
            description: 'Read-only synthetic preview. Listing completeness remains unknown.',
            acceptLabel: 'Close',
            cancelLabel: 'Dismiss',
            fields: [
              {
                type: 'string',
                name: 'fixtureTitle',
                label: source === 'queue' ? 'Post title' : 'Subject',
                disabled: true,
                defaultValue: source === 'queue' ? queueTitle : mailSubject,
              },
              {
                type: 'paragraph',
                name: 'fixtureBody',
                lineHeight: 3,
                label: source === 'queue' ? 'Post body' : 'Message',
                disabled: true,
                defaultValue: source === 'queue' ? queueBody : mailBody,
              },
            ],
          },
        },
      };
    case 'denied':
      return {
        showToast: {
          text: label + ' fixture unavailable: moderator access denied.',
          appearance: 'neutral',
        },
      };
    case 'not-configured':
      return {
        showToast: { text: 'Private fixture not configured for this app.', appearance: 'neutral' },
      };
    case 'unavailable':
      return {
        showToast: {
          text: label + ' fixture not verified. Data may be incomplete; try later.',
          appearance: 'neutral',
        },
      };
  }
};

export type MenuHandler = (
  source: SourceKind,
  body: unknown,
  signal?: AbortSignal,
) => Promise<UiResponse>;

export function privatePlaytestHandlers(
  configuration: unknown,
  trustedContext: () => ModeratorContext,
  sdk: PlaytestSDK,
  makeBudget: BudgetFactory,
) {
  // This config is compiled from independent operator input, not body fields.
  const fixture = parsePrivateFixture(configuration);
  const menu: MenuHandler = async (source, body, signal) => {
    try {
      if (!fixture) return playtestUiResponse(source, 'not-configured');
      const c = { ...trustedContext() };
      if (
        !matchesPrivateContext(c, fixture) ||
        !record(body) ||
        Object.keys(body).length !== 2 ||
        !Object.hasOwn(body, 'location') ||
        !Object.hasOwn(body, 'targetId') ||
        body.location !== 'subreddit' ||
        body.targetId !== fixture.subredditId
      )
        return playtestUiResponse(source, 'denied');
      if (signal?.aborted) return playtestUiResponse(source, 'unavailable');
      // Read menus cannot provision, reset or revoke quota. Only the explicit
      // install event below can provision this fixed private test binding.
      const r = await verifyPrivateFixture(source, c, fixture, sdk, makeBudget(fixture), signal);
      return playtestUiResponse(source, r.status);
    } catch {
      return playtestUiResponse(source, 'unavailable');
    }
  };

  // An operator's actual private installation is the explicit enrollment.
  // This hook performs one scoped community metadata read and quota write only.
  // No real-world mutation of posts, modmail, or community settings.
  const install = async (
    body: unknown,
    signal?: AbortSignal,
  ): Promise<'ready' | 'ignored' | 'unavailable'> => {
    try {
      if (
        !fixture ||
        !record(body) ||
        body.type !== 'AppInstall' ||
        !matchesPrivateInstallation(trustedContext(), fixture) ||
        (body.subreddit !== undefined &&
          (!record(body.subreddit) || body.subreddit.id !== fixture.subredditId)) ||
        signal?.aborted
      )
        return 'ignored';
      const sub = await sdk.getCurrentSubreddit();
      if (!privateCommunity(sub, fixture) || signal?.aborted) return 'ignored';
      const status = await makeBudget(fixture).provision();
      return status === 'ready' && !signal?.aborted ? 'ready' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  };
  return Object.freeze({ menu, install });
}
