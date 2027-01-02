// Compile-only compatibility check against the exact pinned Devvit Web SDK.
// Not registered or callable as a server endpoint.
import type { reddit } from '@devvit/web/server';
import {
  inspectInstalledSource,
  type Installation,
  type Budget,
  type SourceKind,
} from './snapshot.js';

export async function inspectWithSDK(
  sdk: typeof reddit,
  installation: Installation,
  source: SourceKind,
  budget: Budget,
) {
  return inspectInstalledSource(source, installation, sdk, budget);
}

import type { redis } from '@devvit/web/server';
import { DevvitCAS } from './redis-store.js';
import { WakeCoordinator } from './wake-state.js';

export function coordinatorWithSDK(client: typeof redis, installation: Installation) {
  return new WakeCoordinator(new DevvitCAS(client, installation));
}

import {
  diagnoseForModerator,
  type DiagnosticInstallation,
  type ModeratorContext,
  type ReadBudget,
} from './moderator-diagnostic.js';

export async function moderatorDiagnosticWithSDK(
  sdk: typeof reddit,
  serverContext: ModeratorContext,
  installation: DiagnosticInstallation,
  source: SourceKind,
  budget: ReadBudget,
) {
  return diagnoseForModerator(serverContext, installation, source, sdk, budget);
}

import type { OnModMailRequest } from '@devvit/web/shared';
import { inspectInboundModmailMessage } from './modmail-message.js';
export async function messageDiagnosticWithSDK(
  sdk: typeof reddit,
  installation: Installation,
  event: OnModMailRequest,
  budget: ReadBudget,
  now: number,
) {
  return inspectInboundModmailMessage(installation, event, sdk, budget, now);
}
