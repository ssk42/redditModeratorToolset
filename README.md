# Reddit Moderator Toolset

Cross-platform moderator companion for Reddit with an optional Relay service for reliable push and polling aggregation.

## Project Layout
- Flutter app at repo root: `lib/`, `android/`, `ios/`, `macos/`, `web/`, `windows/`, `linux/`
- Relay (Go) at `relay/go`
- Docs at `docs/`
- CI workflows at `.github/workflows/`

See `Architecture.md` for full architecture and `Tasks.md` for the POC plan.

## Flutter
- Install deps: `flutter pub get`
- Analyze: `flutter analyze`
- Test: `flutter test`
- Run (macOS): `flutter run -d macos`

Auth uses `flutter_appauth` + `flutter_secure_storage`. Update `features/auth/auth_service.dart` with your Reddit OAuth client ID and redirect URI before signing in.

## Relay (Go)
- Build: `cd relay/go && go build ./...`
- Test: `cd relay/go && go test ./...`
- Run API locally: `cd relay/go && go run ./cmd/api`
  - Health check: `curl http://127.0.0.1:8080/healthz`
  - The development API binds to loopback by default. `RELAY_BIND_HOST` and `PORT` are explicit overrides.
  - Health/version indicate liveness only. Registration, token linking, preferences and test push return **501 Not Implemented** until authenticated backend services exist.
- Polling core, PostgreSQL fixture tests and deployment gates: [Relay polling](docs/relay-polling.md). The existing worker command remains a no-op.

## CI
GitHub Actions are configured for Flutter and the Go relay in `.github/workflows/`.

The default Playwright command now starts a fresh loopback-only Go relay and
tests its HTTP contract without Reddit credentials or network access to Reddit:

```sh
cd e2e
npm ci
npx playwright install chromium
npm test
```

Use `RELAY_E2E_PORT` if the default port 18080 is unavailable. The previous
Reddit website checks remain separate under `npm run test:live` and must be
explicitly authorized before use; never commit a real session storage file.
The existing hosted workflow needs a separately reviewed update to use the
local suite; see [CI notes](docs/relay-polling.md#ci-and-release-status).

## Diagrams
See `docs/architecture_overview.mmd` for the Mermaid diagram of the system.
