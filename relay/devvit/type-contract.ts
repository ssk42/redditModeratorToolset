// Compile-only check against the published Devvit Web SDK. No live app.
import type {
  OnPostReportRequest,
  OnCommentReportRequest,
  OnAutomoderatorFilterPostRequest,
  OnAutomoderatorFilterCommentRequest,
  OnModActionRequest,
  OnModMailRequest,
  OnPostDeleteRequest,
  OnCommentDeleteRequest,
} from '@devvit/web/shared';
import { wakeHint } from './wake-hint.mjs';

type SupportedTrigger =
  | OnPostReportRequest
  | OnCommentReportRequest
  | OnAutomoderatorFilterPostRequest
  | OnAutomoderatorFilterCommentRequest
  | OnModActionRequest
  | OnModMailRequest
  | OnPostDeleteRequest
  | OnCommentDeleteRequest;

type Installation = { installationKey: string; subredditId: `t5_${string}` };

// The eventual private handler must get Installation through verified server
// context and an authorized registry, not through the incoming JSON.
export function projectWakeHint(installation: Installation, event: SupportedTrigger) {
  switch (event.type) {
    case 'ModMail': {
      // Confirm the SDK exposes conversation/message IDs for a separately
      // reviewed reply-specific design; this wake hint does not retain them.
      const conversationID: string = event.conversationId;
      const messageID: string = event.messageId;
      void conversationID;
      void messageID;
      return wakeHint(installation, {
        type: event.type,
        conversationSubreddit: event.conversationSubreddit,
      });
    }
    case 'PostDelete':
      return wakeHint(installation, {
        type: event.type,
        subreddit: event.subreddit,
        postId: event.postId,
      });
    case 'CommentDelete':
      return wakeHint(installation, {
        type: event.type,
        subreddit: event.subreddit,
        commentId: event.commentId,
      });
    case 'PostReport':
    case 'CommentReport':
    case 'AutomoderatorFilterPost':
    case 'AutomoderatorFilterComment':
    case 'ModAction':
      return wakeHint(installation, { type: event.type, subreddit: event.subreddit });
  }
}
