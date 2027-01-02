# Relay polling: current implementation and next gates

This is the first locally verified slice of Phase 3. It is a library and database
contract, not a service that has been published or connected to a Reddit account.
The API and worker entry points deliberately do not start an authenticated worker,
provision a database, register a device or deliver a push.

## Data flow

The separately tested [Devvit migration rehearsal](devvit-migration.md) must not be
adapted to this planner merely by copying its diagnostic IDs: every Devvit
observation currently has `complete: false` because the SDK may omit rows and
its live listing limits are not verified.

1. An authorized account registry enrolls a specific internal account, subreddit
   and source. The registry, token refresh and device authorization are not
   implemented yet. Never expose the internal store directly to an HTTP caller.
2. The due-job coordinator takes one durable, database-clock lease for the
   supported source kind. Workers skip locked rows, expired jobs can be
   reclaimed, and the current lease is checked both at cursor allocation and
   commit. The worker allocates a scoped sequence and reads the committed cursor
   and preferences. A failed poll may leave a harmless sequence gap.
3. The queue adapter issues only authenticated GETs to the official OAuth
   `/r/{subreddit}/about/modqueue` endpoint. Each page reserves capacity in a
   shared app-wide and per-account budget; sanitized response headers update it
   even on the final page or an error. Redirects are not followed. Truncated,
   malformed, mismatched, canceled or rate-limited traversals return no partial
   observation.
4. The planner establishes the first successful full traversal silently. Later
   observations generate at most one event for each ID absent from the preceding
   complete listing and matching the enabled preferences. An item that leaves a
   complete listing and later returns is a new occurrence. A preference filter
   matches any configured reason; existing and filtered items still enter the
   cursor, so changing a filter does not replay an old queue. The normalized
   account/subreddit/source scope and sequence are included in the event key.
5. The PostgreSQL store commits the successor cursor and thin outbox entries in
   one transaction using a bounded batch insert for the outbox. A stale revision, failed insert or changed preferences
   cannot produce a partially committed transition. An ambiguous acknowledgement
   is resolved through a fresh read of the durable cursor. Changing preferences
   cancels pending entries for that scope without affecting other scopes. An
   explicit opt-out still succeeds if earlier saved preferences are corrupt;
   enabling from corrupt data requires review.

Only the current IDs, source, internal account/subreddit and chosen filter
preferences are persisted. Raw titles, messages, report text, author/moderator
identities, tokens and response bodies do not enter the cursor or outbox. The
outbox contains IDs and event keys, not message content or a device payload.
Push fan-out will need its own event/device deduplication and authorization check.

A complete traversal means all pages **advertised by the upstream API** were
successfully consumed. Reddit listings are not transactional snapshots; a moving
queue or upstream listing cap can still cause missed short-lived items or a
false appearance of removal/re-entry. A production quality review must confirm
listing behavior with an explicitly authorized test community. The local bounds
(100 pages, 10,000 entries, 4 MiB decoded JSON per page and bounded report
metadata) fail closed rather than silently truncating a cursor.

The planner can compare modmail conversation IDs as a separate source, but the
legacy modmail API adapter is **not** implemented or verified. A new reply to
an existing conversation is not equivalent to a new conversation. Validate
folder, owner, pagination and reply-event semantics against official API and
authorized fixtures before enabling it.

## Request budgets

`ratelimit.Budget` is required by the queue adapter. A token bucket counts every
explicit page reservation. It uses configurable global and per-account burst
and refill policies; these are operator settings, **not** a claim about current
Reddit rate allowances. The in-memory implementation is for a single process.
The PostgreSQL implementation locks the common OAuth-client quota group before
both bucket updates and uses database time. Distinct workers must share the
same group ID and exact policy; a mismatched configuration is rejected. An
upstream remaining count can only reduce allowance, and a late response cannot
shorten a stored cooldown. Unknown rate-limit resets use a configured conservative
cooldown. There are no hidden sleep/retry loops in the source.

The due-job coordinator schedules active observations after one minute,
quiet observations after three minutes, and transient failures with bounded
exponential backoff. It never shortens a typed upstream retry hint. Authorization
failures (400/401/403/404) and invalid cursor/scope state suspend that source
until an authorized account registry verifies repaired access and resumes it.
One claim has a bounded polling context and a short, independent completion
context. A stale worker cannot allocate or commit a cursor or overwrite the
new job's due time. The calling worker must still stop scheduling revoked or
disabled relay enrollments. A
scope's notification opt-out is distinct from unlinking the account or
disabling the relay altogether. The latter must stop scheduling, revoke token
access and delete or expire associated state under the authenticated account
lifecycle. This integration is not implemented. The account budget table is
bounded and does not evict active accounts automatically.

## Local verification

Use Go 1.25.0 as pinned in the repository.

```sh
cd relay/go
go mod tidy
go mod verify
go build ./...
go vet ./...
go test -coverprofile=/tmp/relay-coverage.out ./...
go tool cover -func=/tmp/relay-coverage.out
go test -race ./...
```

The ordinary tests use a SQL-driver fixture, deterministic planner tests and
local HTTPS server fixtures. They need no network service or Reddit account.
To exercise actual PostgreSQL transactions, create a **new disposable** local
database whose name starts with `relay_test_`. Set its local connection string
for the integration run:

```sh
# Placeholder only; use credentials for this disposable loopback database.
export RELAY_TEST_POSTGRES_DSN='postgresql://USER:PASSWORD@127.0.0.1:5432/relay_test_local?sslmode=disable'
go test -count=1 -v -run TestPostgres ./internal/pollstore ./internal/reddit
go test -race ./...
unset RELAY_TEST_POSTGRES_DSN
```

The tests refuse non-loopback hosts, unrelated database names, TLS fallbacks or
remote services. They create and remove an unpredictable schema per test, apply
all three embedded migrations in that schema, and verify the real transaction,
rollback, duplicate acknowledgement, concurrent worker, due-claim and end-to-end queue
paths. No production database or Reddit data is needed.

The migrations are `internal/pollstore/001_polling.sql`,
`internal/pollstore/002_budget.sql` and `internal/pollstore/003_schedule.sql`. They are not automatically applied by an
API startup or worker. The future service needs a reviewed migration/version
process, account foreign keys and lifecycle, appropriate restricted database
roles, a retention policy and backups. Do not apply these experimental tables
to an established deployment simply to run the tests.

For local browser HTTP contract checks:

```sh
cd ../../e2e
npm ci
npx playwright install chromium
npm test
```

The local config launches the actual Go API on loopback, refuses to reuse an
existing service, and blocks browser requests outside the fixture origin.
Nothing reads a Reddit storage-state file. The API defaults to a loopback bind,
and its unimplemented registration/OAuth/preferences/test-push routes return
HTTP 501 rather than pretending that work was performed. Health and version
are liveness checks, not a claim of delivery readiness.

## CI and release status

The Go and Flutter gates retain their 75% coverage requirements. This review
proposal corrects two reproducible workflow-validation errors: a secret
expression directly in the browser step condition and a job-level
`hashFiles` condition for a nonexistent Node relay package. A local
`actionlint` run rejects the old definitions and accepts the proposed ones.
The prior push checks failed before any jobs started; this repair is not a
claim that GitHub-hosted tests have run.

The proposed browser job runs only the locked loopback suite with Go and
Node installed; live Reddit tests remain explicit and separate. The Node
gate targets the actual `relay/devvit` package, including SDK, BuildPack and
synthetic acceptance tests. Go runs race tests with a disposable PostgreSQL
17 service named `relay_test_ci` and test-only credentials, never production.
Flutter pins the verified SDK patch, enforces the lockfile, analyzes, tests
and checks coverage. All use standard Ubuntu runners with read-only repository
permissions, no deployment or credential-dependent Reddit tests.

The equivalent local test paths passed using the pinned tools and isolated
Redis/PostgreSQL/browser fixtures. Hosted execution, protection rules and
native platform builds still need verification. Do not enable authenticated
live testing or attach traces with session data without separate authorization
and a privacy review.

Before a production worker can be activated:

- Confirm current official Reddit API access requirements and the intended
  OAuth-client quota; obtain an approved, scoped credential provider.
- Implement authenticated account/device registration, encrypted token storage,
  revocation and authorized preference updates.
- Wire the verified due-job coordinator into an authorized worker process,
  including enrollment revocation, shutdown, operator recovery, and telemetry.
- Verify the modmail API adapter and actual queue behavior on a test community;
  handle new replies separately if required.
- Implement durable push dispatch, per-device idempotency, cancellation
  checks, expiry/retention, and verify synthetic APNs/FCM behavior.
- Run the normal Go, Flutter, browser and hosted review gates and verify the
  real deployment target. No live sends or deployment are part of this slice.

References: [Reddit API listing and modqueue documentation](https://www.reddit.com/dev/api/#GET_about_location), [Reddit Data API FAQ](https://developers.reddit.com/docs/guides/faq), and the repository's [architecture](../Architecture.md).
