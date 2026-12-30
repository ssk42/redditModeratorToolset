// Offline design experiment. Not a Devvit app or external endpoint.
// The caller must obtain the installation/subreddit from authenticated
// Devvit context and its own authorized registry, never from request JSON.
const queueTriggers = new Set([
  'PostReport',
  'CommentReport',
  'AutomoderatorFilterPost',
  'AutomoderatorFilterComment',
  'ModAction',
]);
const fullSubreddit = /^t5_[a-z0-9]{1,120}$/;
const opaqueInstallation = /^[A-Za-z0-9_-]{1,128}$/;

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Treat trigger delivery as a reconciliation hint, NOT proof that an item
// newly entered the queue or that a notification should be sent.
export function wakeHint(trustedInstallation, event) {
  if (
    !isObject(trustedInstallation) ||
    typeof trustedInstallation.installationKey !== 'string' ||
    !opaqueInstallation.test(trustedInstallation.installationKey) ||
    typeof trustedInstallation.subredditId !== 'string' ||
    !fullSubreddit.test(trustedInstallation.subredditId) ||
    !isObject(event)
  )
    return null;

  let source;
  let cleanupId;
  if (queueTriggers.has(event.type)) {
    source = 'queue';
  } else if (event.type === 'ModMail') {
    source = 'modmail';
  } else if (event.type === 'PostDelete' || event.type === 'CommentDelete') {
    source = 'queue';
    const candidate = event.type === 'PostDelete' ? event.postId : event.commentId;
    const pattern = event.type === 'PostDelete' ? /^t3_[a-z0-9]{1,120}$/ : /^t1_[a-z0-9]{1,120}$/;
    if (typeof candidate !== 'string' || !pattern.test(candidate)) return null;
    cleanupId = candidate;
  } else {
    return null;
  }

  // A missing nested subreddit can happen; the trusted installation is
  // authoritative. Explicit inconsistent payload scope must be rejected.
  const described = source === 'modmail' ? event.conversationSubreddit : event.subreddit;
  if (described !== undefined && described !== null) {
    if (
      !isObject(described) ||
      (described.id !== undefined && described.id !== trustedInstallation.subredditId)
    ) {
      return null;
    }
  }
  const hint = {
    installationKey: trustedInstallation.installationKey,
    subredditId: trustedInstallation.subredditId,
    source,
    // Reports may be duplicated or arrive out of order. Coalesce the dirty
    // scope, then query an authorized complete snapshot; do not send direct
    // alerts from this hint.
    action: cleanupId ? 'review_cleanup_and_reconcile' : 'reconcile',
    coalescingKey: `${trustedInstallation.installationKey}:${trustedInstallation.subredditId}:${source}`,
  };
  if (cleanupId) hint.cleanupItemId = cleanupId;
  return hint;
}
