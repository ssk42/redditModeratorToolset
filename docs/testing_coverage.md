## Test Coverage Policy

- Minimum coverage: 75% lines for both Flutter and Go modules.
- Enforced in CI via GitHub Actions.

### Flutter
- Run tests with coverage:
  - `flutter test --coverage`
- Coverage file: `coverage/lcov.info`
- CI enforces threshold using `lcov --summary` parsing.

### Go (Relay)
- Run tests with coverage:
  - `cd relay/go && go test -coverprofile=coverage.out ./...`
- Coverage file: `relay/go/coverage.out`
- CI enforces threshold using `go tool cover -func` parsing.


### Relay integration and local HTTP smoke

The ordinary Go suite includes SQL-driver fixtures, TLS loopback queue fixtures,
concurrency regressions and planner fuzz seeds. For actual PostgreSQL transactions,
see [Relay polling](relay-polling.md#local-verification). A real database run is
opt-in, restricted to a numeric loopback host and a database named
`relay_test_*`, and uses isolated, temporary schemas. Do not point it at a
production or shared data database.

The default browser test command is `cd e2e && npm ci && npm test` after installing
Playwright Chromium. It starts the actual Go API on loopback and never accesses
Reddit. External website checks are separate and not part of the local gate.
