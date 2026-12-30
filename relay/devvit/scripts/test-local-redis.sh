#!/usr/bin/env bash
# Optional integration gate. Spins up only an ephemeral, password-protected
# loopback fixture. Does not connect to a configured/shared Redis deployment.
set -euo pipefail
cd "$(dirname "$0")/.."
server=${REDIS_SERVER_BIN:-redis-server}
cli=${REDIS_CLI_BIN:-redis-cli}
command -v "$server" >/dev/null
command -v "$cli" >/dev/null
command -v python3 >/dev/null
dir=$(mktemp -d /tmp/relay-devvit-test-XXXXXXXX)
chmod 700 "$dir"
umask 077
printf 'relay-devvit-synthetic-only\n' > "$dir/fixture-marker"
fixture_pid=
success=false
cleanup() {
  if [[ -n "$fixture_pid" ]]; then
    kill "$fixture_pid" 2>/dev/null || true
    wait "$fixture_pid" 2>/dev/null || true
  fi
  # The private credentials exist only for this fixture. Never print or upload
  # them; remove them regardless of test outcome.
  rm -f "$dir/connection.json" "$dir/redis.conf"
  unset REDISCLI_AUTH
  if [[ "$success" == true ]]; then
    rm -f "$dir/redis.log" "$dir/redis.pid" "$dir/fixture-marker"
    rmdir "$dir" 2>/dev/null || true
  else
    printf 'Fixture stopped. Diagnostic logs (no connection credentials): %s\n' "$dir" >&2
  fi
}
trap cleanup EXIT
fixture_dir="$dir" python3 - <<'PY'
import os, socket, json, secrets
from pathlib import Path
d=Path(os.environ['fixture_dir'])
with socket.socket(socket.AF_INET,socket.SOCK_STREAM) as s:
    s.bind(('127.0.0.1',0))
    port=s.getsockname()[1]
password=secrets.token_hex(32)
(d/'connection.json').write_text(json.dumps({'host':'127.0.0.1','port':port,'password':password}))
(d/'redis.conf').write_text(
    f'bind 127.0.0.1\nprotected-mode yes\nport {port}\nrequirepass {password}\n'
    f'save ""\nappendonly no\ndaemonize no\nlogfile "{d}/redis.log"\n'
    f'pidfile "{d}/redis.pid"\ndir "{d}"\n')
PY
port=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["port"])' "$dir/connection.json")
REDISCLI_AUTH=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["password"])' "$dir/connection.json")
export REDISCLI_AUTH
"$server" "$dir/redis.conf" &
fixture_pid=$!
ready=false
for _ in $(seq 1 100); do
  if ! kill -0 "$fixture_pid" 2>/dev/null; then break; fi
  if "$cli" -h 127.0.0.1 -p "$port" ping 2>/dev/null | grep -qx PONG; then
    ready=true
    break
  fi
  sleep .1
done
[[ "$ready" == true ]]
kill -0 "$fixture_pid"
# No fixture should ever be sharing an existing database.
[[ "$("$cli" -h 127.0.0.1 -p "$port" dbsize)" == 0 ]]
RELAY_TEST_REDIS_DIR="$dir" node --test redis.integration.test.mjs
[[ "$("$cli" -h 127.0.0.1 -p "$port" dbsize)" == 0 ]]
printf 'All synthetic fixture keys removed; stopping local Redis.\n'
success=true
