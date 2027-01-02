import test from 'node:test';
import assert from 'node:assert/strict';
import { wakeHint } from './wake-hint.mjs';

const trusted = { installationKey: 'fixture_a', subredditId: 't5_example' };
const base = {
  installationKey: 'fixture_a',
  subredditId: 't5_example',
  source: 'queue',
  action: 'reconcile',
  coalescingKey: 'fixture_a:t5_example:queue',
};

for (const type of [
  'PostReport',
  'CommentReport',
  'AutomoderatorFilterPost',
  'AutomoderatorFilterComment',
  'ModAction',
]) {
  test(`${type} becomes only a queue reconciliation hint`, () => {
    const event = {
      type,
      subreddit: { id: 't5_example', name: 'PRIVATE_NAME' },
      post: { id: 't3_abc', title: 'PRIVATE_TITLE', body: 'PRIVATE_BODY' },
      comment: { body: 'PRIVATE_COMMENT' },
      reason: 'PRIVATE_REPORT',
      moderator: { id: 'PRIVATE_MOD' },
    };
    const hint = wakeHint(trusted, event);
    assert.deepEqual(hint, base);
    assert.ok(!JSON.stringify(hint).includes('PRIVATE'));
  });
}
test('missing optional nested subreddit uses only trusted installation', () => {
  assert.deepEqual(wakeHint(trusted, { type: 'PostReport' }), base);
});
test('wrong explicit subreddit is rejected', () => {
  assert.equal(wakeHint(trusted, { type: 'PostReport', subreddit: { id: 't5_wrong' } }), null);
  assert.equal(wakeHint(trusted, { type: 'PostReport', subreddit: 't5_example' }), null);
});
test('modmail wakes only the owning installation, not a destination or author', () => {
  const event = {
    type: 'ModMail',
    conversationSubreddit: { id: 't5_example' },
    destinationSubreddit: { id: 't5_other' },
    conversationId: 'abc',
    messageId: 'def',
    messageAuthor: { id: 'PRIVATE_USER' },
  };
  assert.deepEqual(wakeHint(trusted, event), {
    ...base,
    source: 'modmail',
    coalescingKey: 'fixture_a:t5_example:modmail',
  });
  assert.equal(wakeHint(trusted, { ...event, conversationSubreddit: { id: 't5_wrong' } }), null);
});
test('duplicate and reordered report events coalesce by scope, not report count', () => {
  assert.deepEqual(
    wakeHint(trusted, { type: 'PostReport', reason: 'a' }),
    wakeHint(trusted, { type: 'CommentReport', reason: 'b' }),
  );
});
test('deletions carry only an identity for a future authorized cleanup review', () => {
  const post = wakeHint(trusted, {
    type: 'PostDelete',
    postId: 't3_abc',
    author: { name: 'PRIVATE' },
  });
  assert.deepEqual(post, {
    ...base,
    action: 'review_cleanup_and_reconcile',
    cleanupItemId: 't3_abc',
  });
  const comment = wakeHint(trusted, { type: 'CommentDelete', commentId: 't1_xyz' });
  assert.equal(comment.cleanupItemId, 't1_xyz');
  assert.equal(wakeHint(trusted, { type: 'CommentDelete', commentId: 't3_wrong' }), null);
  assert.equal(wakeHint(trusted, { type: 'PostDelete' }), null);
});
test('separate installation IDs cannot share dirty keys', () => {
  const other = wakeHint({ ...trusted, installationKey: 'fixture_b' }, { type: 'PostReport' });
  assert.notEqual(other.coalescingKey, base.coalescingKey);
});
test('missing or invalid trusted context and unrelated events do nothing', () => {
  assert.equal(wakeHint(null, { type: 'PostReport' }), null);
  assert.equal(wakeHint({ ...trusted, subredditId: 'bad' }, { type: 'PostReport' }), null);
  assert.equal(wakeHint({ ...trusted, installationKey: 'bad/path' }, { type: 'PostReport' }), null);
  assert.equal(wakeHint(trusted, { type: 'PostCreate' }), null);
  assert.equal(wakeHint(trusted, null), null);
});
