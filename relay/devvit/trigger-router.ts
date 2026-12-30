// Server-side adapter contract. There is intentionally no HTTP endpoint; the
// caller must bind this only to verified Devvit triggers after app review.
import type { context } from '@devvit/web/server';
import { wakeHint } from './wake-hint.mjs';
import { wakeKey, type Enrollment, type WakeCoordinator, type Result } from './wake-state.js';
import type { SourceKind } from './snapshot.js';

export type ContextView = Pick<typeof context, 'appSlug' | 'subredditId' | 'subredditName'>;
export type RegisteredInstallation = Readonly<{
  appSlug: string;
  installationKey: string;
  subredditId: `t5_${string}`;
  subredditName: string;
  enrollments: Readonly<Partial<Record<SourceKind, Enrollment>>>;
}>;
export interface AuthorizedRegistry {
  // Must verify current installation, opt-in and authorized source independently.
  // No user/account/installation key from incoming event JSON may replace it.
  findInstallation(
    appSlug: string,
    subredditId: string,
  ): Promise<RegisteredInstallation | undefined>;
}
type RouteResult =
  Result | Readonly<{ status: 'ignored' | 'registry-mismatch' | 'registry-unavailable' }>;
const slug = /^[A-Za-z0-9_-]{1,128}$/;
const id = /^t5_[a-z0-9]{1,120}$/;
const name = /^[A-Za-z0-9_]{1,64}$/;

export async function routeTrigger(
  trustedContext: ContextView,
  event: unknown,
  registry: AuthorizedRegistry,
  coordinator: Pick<WakeCoordinator, 'apply'>,
  now: number,
): Promise<RouteResult> {
  // Copy only server-owned context fields before any await. In particular,
  // userId/clientData/LOID and incoming authors are neither read nor retained.
  const appSlug = trustedContext?.appSlug;
  const subredditId = trustedContext?.subredditId;
  const subredditName = trustedContext?.subredditName;
  if (
    typeof appSlug !== 'string' ||
    !slug.test(appSlug) ||
    typeof subredditId !== 'string' ||
    !id.test(subredditId) ||
    typeof subredditName !== 'string' ||
    !name.test(subredditName)
  )
    return { status: 'ignored' };
  let registered: RegisteredInstallation | undefined;
  try {
    registered = await registry.findInstallation(appSlug, subredditId);
  } catch {
    return { status: 'registry-unavailable' };
  }
  if (!registered) return { status: 'ignored' };
  if (
    registered.appSlug !== appSlug ||
    registered.subredditId !== subredditId ||
    typeof registered.subredditName !== 'string' ||
    !name.test(registered.subredditName) ||
    registered.subredditName.toLowerCase() !== subredditName.toLowerCase() ||
    typeof registered.installationKey !== 'string' ||
    !slug.test(registered.installationKey) ||
    !registered.enrollments
  )
    return { status: 'registry-mismatch' };
  const hint = wakeHint({ installationKey: registered.installationKey, subredditId }, event);
  if (!hint || (hint.source !== 'queue' && hint.source !== 'modmail')) return { status: 'ignored' };
  const source: SourceKind = hint.source;
  const enrollment = registered.enrollments[source];
  if (!enrollment) return { status: 'ignored' };
  try {
    wakeKey(enrollment);
  } catch {
    return { status: 'registry-mismatch' };
  }
  if (
    enrollment.installationKey !== registered.installationKey ||
    enrollment.subredditId !== subredditId ||
    enrollment.source !== source
  ) {
    return { status: 'registry-mismatch' };
  }
  // Deletion events cause a reconciliation wake. There is no durable Reddit
  // content in this store. Do not persist cleanupItemId or delete anything from
  // an ambiguous deletion/removal event. A future content store requires its
  // own authorized deletion lifecycle before deployment.
  return coordinator.apply(enrollment, { type: 'hint' }, now);
}
