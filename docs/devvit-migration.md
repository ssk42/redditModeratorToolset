# Moderator Toolset: Reddit access and Devvit migration decision

Status: **offline SDK rehearsal and private playtest candidate**, January 2, 2027. The Flutter app and Go
relay remain unchanged by this Devvit package. No production app, account access,
native or Reddit push delivery, or external bridge has been established.

## Decision first: preserve the native client only through approved access

Reddit's [app-registration notice](https://developers.reddit.com/app-registration)
says unregistered Data API access starts being removed on **January 12, 2027**,
with remaining public API access ending in March 2027. Existing registration
and approval for this particular tool are not verified. The account owner
should confirm the registration and scope using their human Reddit account;
do not create a replacement OAuth client or switch to an unapproved endpoint
as a workaround.

| Option | What it would preserve | Gate |
| --- | --- | --- |
| Approved standalone Data API access | Existing native Flutter UI and the Go relay's scoped snapshot/outbox approach. | Verify registration, approved use case, actual quota and scopes (including queue and mail). Implement account/device authorization and deletion/retention before enabling worker. |
| In-Reddit Devvit moderator tool | Installation-local read-only moderation views and event-driven reconciliation. | Register/review an actual Devvit app, grant the correct moderator scope and install in a dedicated authorized test community. |
| Native companion of a Devvit app | Potential cross-platform client, if Reddit permits the specific external interaction. | External access is a distinct approval question, not implied by an installation. No bridge, endpoint, token, transmission or new login is in the rehearsal. |

The [developer FAQ](https://developers.reddit.com/docs/guides/faq) distinguishes
Devvit-hosted tools from external Data API applications. A Devvit login does not
issue an external app's OAuth client credentials. [HTTP Fetch](https://developers.reddit.com/docs/capabilities/server/http-fetch)
requires exact reviewed HTTPS domains and app terms/privacy disclosure;
[External Endpoints](https://developers.reddit.com/docs/capabilities/server/external-endpoints)
are limited access. A secret for a trusted server is not a credential to ship
in a public native or web client.

[Devvit push notifications](https://developers.reddit.com/docs/capabilities/notifications/pn-best-practices)
are a gated beta marketed to games, with opt-in and copy review. Do not assume
the moderation tool qualifies or that game notification limits can satisfy
moderation workflows. Keep push delivery disabled until the relevant feature
and use case are explicitly approved.

## What the rehearsal verifies

All tests in [relay/devvit](../relay/devvit/README.md) use fabricated data only.
The pinned Devvit Web SDK is 0.15.9.

1. **Source acquisition is bounded and diagnostic.** Use the installed
   community, never a payload's substitute subreddit. Read queue pages through
   the SDK's async Listing iterator, checking its buffer, cursor exhaustion,
   page/item limits and budget before starting another read. Modmail inbox
   samples use a scoped name, ordered conversation IDs and an explicit terminal
   empty page rather than assuming a short page is final. Each conversation
   owner must match the installed community. Duplicates, mismatch, incomplete
   reads, malformed data, quota refusal and cancellation discard all partial
   items. A diagnostic count is an observed sample, not a total or a new alert.

2. **Actual SDK discrepancies reproduced locally.** The pinned
   `Subreddit.aboutLocation` implementation applies its original options after
   the per-read options; supplying a large overall `limit` may unintentionally
   change a page request. Our adapter sets the Listing item cap after
   construction and avoids `.all()`/ `.get()` loops that can stall on empty,
   nonterminal pages. The actual SDK `parseListing` can silently omit invalid
   children or return an empty result for absent listing data. A fixture proves
   one valid row can survive alongside a malformed child without an error, so
   apparent SDK exhaustion is **not sufficient evidence of full coverage**.
   The public modmail type calls the owning subreddit `subreddit`; the SDK's
   runtime transform retains the underlying RPC `owner` object. Accept either
   full matching ID and reject contradictory owner shapes. Bare or missing
   owner IDs are not guessed. These are tested with the actual SDK and
   synthetic RPCs, not a live platform response.

3. **Fresh source-level moderator permissions.** For an interactive diagnostic,
   verify server-context user ID, app installation and community. Fetch the
   current user's exact ID, then their targeted moderator relationship and
   granular permissions, not a global moderator flag. [Official permission
   guidance](https://support.reddithelp.com/hc/en-us/articles/15484498369428-User-Management-moderators-and-permissions)
   identifies Posts & Comments access for the queue and Mail access for
   modmail; full permissions grant both. Recheck before returning even a
   diagnostic count. Unknown or removed permissions discard the count. No
   durable permission grant or private content is returned to the client.

4. **Modmail message diagnostic.** A conversation snapshot cannot distinguish
   a new reply in an existing conversation. The [trigger catalog](https://developers.reddit.com/docs/capabilities/server/trigger-events)
   includes exact conversation/message IDs. Verify a recent participant-user
   message in a current user-to-subreddit conversation, with exact owner and
   message identity, `markRead:false`, current inbox state and no later
   moderator response. Ignore outgoing, internal, automatic, ambiguous,
   archived and stale events. The current SDK fetches a full conversation
   including text; the code never accesses or stores the body, subject or
   participant identity. A live implementation requires review of whether
   metadata-only verification is possible or this fetch is justified.
   `notificationEligible` is always false; no message-key retention or delivery
   is implemented.

5. **Event coalescing, bounded work and lifecycle.** Events are asynchronous,
   may duplicate or arrive out of order. An independent registry resolves
   server application and community to an enrolled source; arbitrary event
   fields cannot choose the destination. A content-free dirty bit coalesces
   hints, preserves a concurrent hint during an older claim, and enforces
   minimum intervals and backoff. Lease expiry permits recovery, while stale
   completion and revoked epochs cannot claim or clear work. Conflicting
   worker policy is rejected. An explicit revocation/longer cooldown does not
   fail merely because a server clock moved backward. Installation-local
   storage uses one shared integer-credit quota for queue, mail and permission
   reads; mismatched policy, unknown state and uncertain writes fail closed.
   This is an operator-controlled fixture quota, **not** Reddit's actual
   allowance. SDK calls can contain hidden RPCs; verify real budgets and clock
   behavior before activation. No automatic re-enrollment or resume from a
   trigger.

6. **Durability tests.** SDK development mocks verify serial Redis operations
   and protocol shapes, but their WATCH implementation is not a sufficient
   concurrency oracle. The optional test script uses a separate real local
   Redis instance with fabricated keys and an RPC shim driving the actual
   pinned SDK transaction decoder. It tests racing claims, late hints,
   revocations, shared budgets, cooldown, and ambiguous acknowledgements,
   without any hosted Redis or Reddit connection.

## January 2 private acceptance candidate

The [private playtest runbook](devvit-private-playtest.md) proves the two core
read-only workflows through the actual pinned SDK and generated server, with a
private installation binding, exact synthetic post/participant thread,
permission rechecks, conservative list/detail budgets and a read-only preview.
The actual CLI BuildPack and UI transformer accept the local candidate. The
menu adapter never presents unavailable or denied data as an empty inbox.
There is no app registration, external integration, live subreddit test or
production deployment; the named private app, subreddit, exact seeds and
authorized account must be confirmed before a live test. The check remains
positive evidence about one known record only, **not full inbox coverage**.

## Production gates (not implemented)

- Confirm the intended access path and developer approval. Use one designated
  test community, synthetic user/content fixtures and expressly authorized
  moderator access. Inspect actual paging, owner IDs, report metadata,
  conversation message roles, permissions, rate limits and masked/deleted
  content. Normal platform approval and community administrator consent apply.
- For any complete-snapshot integration, establish a source contract that can
  distinguish omissions, caps and actual exhaustion. If that cannot be proven,
  do not use absence to infer deletion/re-entry. All rehearsal results retain
  `complete: false`. The prior Go source remains inactive and rejects
  incomplete input.
- Implement a registry with authenticated installation/user enrollment, active
  opt-in, source permissions, current consent, revocation and access checks
  around each real operation. The current control records and quota are
  separately stored: a real reconciliation/outbox must verify authorization
  and the specific lease in its **actual commit transaction**, not merely
  when finishing later. No live commits or notification fan-out exist.
- Retain only necessary data; require deletion handling, documented lifecycle,
  consent and retention limits before persisting Reddit item IDs or message
  deduplication keys. A post/comment delete trigger can also mean moderator
  removal; it only marks dirty in this content-free fixture. Do not assume
  that a deletion hint authorizes purging an unrelated record. See
  [Devvit Rules](https://developers.reddit.com/docs/devvit_rules) and the
  [Reddit Data API guidance](https://support.reddithelp.com/hc/en-us/articles/16160319875092-Reddit-Data-API-Wiki).
- Determine whether in-platform notifications support moderation or whether
  a specifically approved native access path is needed. Do not send content,
  device IDs, credentials or external webhooks from the fixture. At launch,
  permission/opt-in must be verified again before any recipient can get a
  message, and the actual approved delivery platform must supply deduplication
  and policy limits.
- Wire only reviewed routes and one bounded coordinator schedule per intended
  installation. Test permission loss, uninstall/reinstall, revocation,
  duplicate/out-of-order triggers, scheduler recovery, consent, output
  redaction and actual approved data lifecycle.
- Pass normal native, Go, browser, Devvit and hosted CI gates. The separate
  CI repair proposal replaces the invalid Node and browser definitions with
  local Devvit and relay fixture gates; hosted execution remains unverified.
  The rehearsal package has normal local npm gates without deploying an app.

## Safe fallback for the native client

If Reddit returns unauthorized/forbidden or access is not registered, do not
retry aggressively, switch API origins or display an empty queue as verified.
Keep existing users' local state intact; show a clear access/temporary-error
state and the official approval path. The current Flutter API adapters remain
unchanged in this rehearsal; native UI and platform builds need their own
verified toolchain and tests.
