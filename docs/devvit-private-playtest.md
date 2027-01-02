# Private Devvit playtest: queue and modmail

**Status: offline acceptance candidate.** The actual pinned Devvit SDK, HTTP
server wrapper, generated CommonJS bundle, CLI BuildPack and actor UI
transformer have been exercised locally using fabricated responses. No Reddit
account, app registration, private community, real inbox, live installation or
deployment has been verified. Do not report a production outage or native
migration from these tests.

The product remains a Flutter moderator companion with an optional small relay.
This pilot is a separate, narrow way to prove its two essential workflows inside
Reddit before asking for any external integration approval. It does not create
a replacement OAuth credential or expose a relay endpoint.

## 1. Run the offline acceptance gate

From the repository root:

```sh
cd relay/devvit
# Node 22.12+ for local tests; Node 24.18+ for current official CLI quickstart.
npm ci --ignore-scripts
npm run check
npm test
npm run test:coverage
```

No login or network connection to Reddit is used. The tests include:

- actual SDK queue paging and modmail-owner/message transformations;
- one fixed synthetic post and one fixed synthetic participant conversation,
  each read by exact ID after its listing is observed;
- granular posts/mail permission checks before reading and again before
  returning the preview;
- the real `createServer` middleware and compiled candidate bundle, on a
  disposable loopback socket with synthetic Devvit context;
- first-party BuildPack packaging of the exact server bytes and first-party UI
  conversion into two disabled field values (read-only form);
- disabled, wrong-scope, public, revoked, budget-exhausted, malformed, incomplete,
  cancelled and uninstalled paths. None are presented as an empty inbox.

The optional real Redis gate exercises the two pilot previews sharing actual
WATCH/MULTI/EXEC credit, a concurrent detail-reservation race and a lost detail
reservation acknowledgement that never permits the post read. See
[package instructions](../relay/devvit/README.md). These are local tools and
fixtures, not proof of hosted Redis semantics, live platform acceptance or
production listing completeness.

## 2. Prepare the dedicated test data (future, intentionally manual)

Use the [official mod-tool quickstart](https://developers.reddit.com/docs/quickstart/quickstart-mod-tool)
and [Devvit CLI guide](https://developers.reddit.com/docs/guides/tools/devvit_cli)
to register a **new dedicated private test app** using the authorized owner's
developer account. Do registration in a separate scratch directory, not in
this repository or a generated candidate. Independently verify the exact app
slug and ownership. Do not repurpose an existing production app.

Create or designate a small **private, synthetic-only subreddit** that the
operator moderates. Do not use an existing community with real modqueue or
modmail records, even if it is private. Verify its exact name and full
`t5_...` ID through the authorized developer tools. No actual subreddit or
account details belong in the repository, screenshots, or shared diagnostics.

Prepare exactly these two records using consenting test accounts and Reddit's
normal UI. Nothing in this package makes posts, files reports, sends modmail,
replies, approves, removes, locks, archives or marks mail read.

| Source | Exact record |
| --- | --- |
| Mod queue | Text post titled `Moderator Toolset QA: queue fixture` with body `Synthetic queue fixture for private acceptance testing.`. Ensure it is present in the test moderator queue by a single test report from a consenting test account. Obtain its full `t3_...` ID. |
| Modmail | One incoming participant-user conversation, subject `Moderator Toolset QA: mail fixture`, body `Synthetic modmail fixture for private acceptance testing.`. No reply or internal note. Obtain the exact base36 conversation ID (without a thing prefix) from the authorized test modmail UI. |

The queue pilot intentionally covers a text post, not arbitrary comments or
media. The mail pilot intentionally covers exactly one incoming participant
message, not arbitrary real messages. If the exact plain-text marker or
message role/shape cannot be verified, stop and investigate the fixture/API
contract; do not relax the guard or substitute a real record.

## 3. Build an isolated, local-only candidate

Copy `relay/devvit/private-fixture.example.json` to
`relay/devvit/private-fixture.local.json` (already ignored by Git), or a private
file outside the checkout. The example is disabled and fictional. Edit it to
contain the independently verified app slug, subreddit ID/name, the two exact
fixture IDs, a unique pilot installation key and enrollment epoch. Enable it
only for the explicitly authorized private pilot. No token, password, email,
user name, real data or external endpoint belongs in this JSON.

From `relay/devvit`:

```sh
npm run prepare:playtest -- private-fixture.local.json
# The command prints a fresh .playtest-build/candidate-... directory.
unset DEVVIT_APP_NAME DEVVIT_SUBREDDIT
npm run verify:playtest -- .playtest-build/candidate-REPLACE_ME private-fixture.local.json
```

This creates a private local directory containing the exact SDK-validated
`devvit.json`, a single CommonJS server bundle, minimal package metadata,
fixture-binding digest and artifact hashes. The preflight compares the
independent configuration, **including exact seed IDs and epoch**, and rejects
changed files, extra files, symlinks, and CLI environment overrides. The hashes
are integrity checks, not a signed attestation; regenerate from reviewed source
before an authorized upload. The bundle contains fixture IDs and must stay out
of Git and unrelated sharing. The example config and test fixtures intentionally
contain only fake IDs.

The test candidate requests Reddit API access (the SDK's moderator scope is
not a granular read-only capability), installation Redis, two moderator menu
entries, one no-op form close endpoint, and one install lifecycle event. The
app code performs only the specified reads plus content-free quota
initialization/reservations. No scheduler, user-action scope, external
endpoint, HTTP fetch, payments, upload, notification, or public web route is
enabled. The compiled server trusts platform-authenticated context; do not run
it as an internet-facing service.

## 4. Future live gate: private upload and exact installation

**Not performed by the offline commands.** Only after the owner confirms the
private test app, account, subreddit, actual fixture IDs and current platform
terms:

1. Use the pinned CLI version (`devvit@0.15.9`) with the currently supported
   Node runtime, from the freshly verified generated directory. Clear the
   environment overrides again and ensure there is no local `.env`. Verify
   the CLI account is the expected owner. A custom app slug is not permission
   to create or upload a different app.
2. Use the CLI's private upload workflow, not publish. Confirm the actual app
   slug, private version and exact target before any install. If the CLI
   proposes creating a different app or a default subreddit, stop; do not
   accept an unexpected destination. Version 0.15.9 can select a prior
   uploaded version for an existing subreddit if a prebuilt project has no
   dev script, and first-time setup can create a default test subreddit.
   Do not rely on a bare `playtest` invocation to select these exact bytes.
   After an authorized private upload, install the **exact returned version**
   to the exact pre-verified dedicated subreddit. See the official
   [CLI guide](https://developers.reddit.com/docs/guides/tools/devvit_cli) for
   upload and install syntax; do not use a public publish command.
3. A fresh scoped `AppInstall` event provisions content-free quota state
   after checking the private community metadata. A missing install event,
   wrong app/community, public community, expired quota or revoked epoch
   cannot provision from a menu read. An upgrade is not treated as a fresh
   install. If the app was previously installed, establish the new exact
   version and fresh private enrollment through the normal authorized
   lifecycle; never silently re-enable a production installation.

### Acceptance checklist

In the private subreddit, use the moderator menu entries **QA: Check queue
fixture** and **QA: Check modmail fixture**.

| Scenario | Observable result |
| --- | --- |
| Moderator with both permissions, both seeded records | Two separate read-only previews display the exact synthetic title/subject and body. Each says listing completeness remains unknown. Close/Dismiss does not action any record. |
| Posts permission only | Queue preview can pass; mail is denied or its menu is hidden. |
| Mail permission only | Mail preview can pass; queue is denied or its menu is hidden. |
| Nonmoderator/logged out | No available moderator action or explicit access-denied response; no source read. |
| Seed missing, changed, capped data, SDK error, omitted rows or rate exhaustion | Neutral "fixture not verified" / incomplete response, never "empty inbox." |
| Wrong installation, public scope, revoked quota or unavailable SDK | No successful preview. Test scope mismatches and malformed data offline; **do not make a private community public or attempt unauthorized requests** to test these cases. |

The local quota permits 32 initial bounded read reservations and replenishes
one every 60 seconds, not Reddit's actual rate limit. The two positive probes
use 27 reserved operations under the pinned synthetic fixture, leaving five
for one denied-role check. Further scenarios may require waiting for quota
replenishment. Do not reset the quota, alter the epoch, or loop retries to
force a success. If capacity is not available, report unavailable.

Confirm on Reddit that the test post is still unchanged and that the mail
thread's read state was not affected by viewing the preview. The API detail
uses `markRead:false`; hosted behavior is a gate, not assumed from the harness.
Do not open the actual unread modmail conversation in the UI merely to validate
read state, because doing so may change it. Record only pass/fail, role,
status, time, app version and redacted error category; do not retain
conversation IDs, usernames, report reasons or message text in a report.

After the test, use the normal authorized uninstall process for that dedicated
app/test community if no further testing is planned. Stopping a playtest
session does not necessarily uninstall the app. No production rollout,
integration, source completeness, external data retention or notification
entitlement is established by a positive test.

## Native companion remains a separate decision

Reddit's [External Endpoints](https://developers.reddit.com/docs/capabilities/server/external-endpoints)
feature is limited to approved trusted services; it is not an end-user
moderator identity grant. If the native companion is pursued, the separate
question for Reddit is whether a trusted relay may mediate an authenticated
moderator's access across separately opted-in installations, how current
community-level permissions are checked, and what data may be returned to the
Flutter client. A relay token must never ship in the native app. No request has
been sent, no legacy client is confirmed active, and no external
bridge or native release is part of this pilot.
