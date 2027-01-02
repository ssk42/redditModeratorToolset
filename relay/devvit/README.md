# Devvit migration rehearsal (offline)

This private package is an SDK integration experiment for the Moderator Toolset.
It has an **offline-only private playtest candidate builder**, not a registered
or installed app. There is no committed `devvit.json`, external endpoint, app
slug registration, authenticated CLI execution, credential provider, scheduler
registration, live Reddit connection, account data, durable content store,
notification send, or production deployment. See the
[private playtest runbook](../../docs/devvit-private-playtest.md) for the two
fixture previews and the separately authorized live gate.

## Run the actual package tests

Use Node 22.12+ (the project pins Node 22), with the committed lockfile:

```sh
npm ci --ignore-scripts
npm run check
npm test
```

`npm test` compiles the TypeScript against the exact pinned SDK and runs
deterministic Node fixtures plus the official Devvit in-memory test harness.
The harness intercepts SDK calls; moderation and modmail RPCs are explicitly
replaced with synthetic responses because the stock mocks do not implement
those capabilities. No Reddit login or outbound HTTP is needed. The private
playtest gates exercise the pinned SDK's actual local HTTP wrapper, bundled
CommonJS server, BuildPack packaging and read-only UI effect transformer;
HTTP tests use disposable loopback only.

For the optional real Redis concurrency gate, install Redis locally from a
trusted distribution first, then run:

```sh
npm run test:redis
```

The script creates a new password-protected loopback-only disposable process,
uses random fixture key prefixes, verifies the database is empty before and
after, and stops the process. It never uses a configured Redis URL or a shared
database. `REDIS_SERVER_BIN` and `REDIS_CLI_BIN` optionally select verified local
binaries. Every test uses the real SDK `TxClient` with a local synthetic RPC
shim backed by actual Redis WATCH/MULTI/EXEC. That verifies Redis behavior and
the SDK response decoding, **not** hosted Devvit's network/plugin behavior or
its real transaction limits.

## Components

| File | What it proves locally |
| --- | --- |
| `wake-hint.mjs`, `type-contract.ts` | Typed trigger shape; report, auto-filter, mod action, mail and deletion signals become scoped hints, not pushes. |
| `trigger-router.ts` | Trusted installed context and independent registry mapping; ignores author, recipient and payload-provided installation keys. |
| `snapshot.ts` | Bounded SDK enumeration, explicit source/owner checks, sanitized error, no partial results; advertised exhaustion is never production completeness. |
| `moderator-diagnostic.ts` | Fresh, targeted moderator permissions before and after a read; returns only diagnostic observed count, not raw IDs, titles or message/report text. |
| `modmail-message.ts` | Exact incoming participant message verification, even for an existing conversation; read-only `markRead:false`, no notification eligibility granted. |
| `wake-state.ts` | Content-free durable dirty bit, fenced lease, retries/cooldown, explicit epoch lifecycle and policy pin. |
| `read-budget.ts` | One shared per-installation token budget for both sources and permission reads; integer time credit, fail-closed CAS and cooldown. |
| `redis-store.ts` | SDK installation-only, bound storage keys; positive acknowledgement required for a claim or quota reservation. |
| `private-playtest.ts` | Exact fixed synthetic post/thread observation and detail read, private community, fresh permission checks, no full listing claim. |
| `private-playtest-menu.ts`, `private-playtest-http.ts`, `private-playtest-app.ts` | Two internal read-only menu previews, disabled form fields, no-op close, bounded body/deadline, explicit scoped quota initialization. |
| `scripts/prepare-private-playtest.mjs`, `scripts/verify-private-playtest.mjs` | Deterministic local-only candidate build and independent scope, hash, file, syntax and CLI-override preflight. |

No real app or worker has been installed or activated. The optional pilot only
shows the fixed verified synthetic marker, not raw source data or inbox totals. In particular, the diagnostic
observation's `complete` field is always false. The existing Go planner rejects
an incomplete listing; do not reinterpret a sample or trigger as complete.

A registry, lifecycle revalidation, reviewed source semantics, and durable
fencing of a real reconciliation commit would have to be implemented and
verified before enabling the coordinator in production. See
[the decision document](../../docs/devvit-migration.md).
