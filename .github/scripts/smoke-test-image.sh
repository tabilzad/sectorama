#!/usr/bin/env bash
#
# Start a built Sectorama image and check that it actually works before it is
# published: the server comes up, reports the version it was built with, serves
# the web UI and the API, keeps its database in the /data volume and stays up.
#
# Usage: smoke-test-image.sh <image> <expected-version>
#
# The container runs with mock disk discovery and no INFLUXDB_* variables, the
# way a fresh install without InfluxDB starts. Requests are made with busybox
# wget inside the container and JSON is read with the image's own Node.js, so
# no host port is published and the host needs nothing but docker.
#
# Environment:
#   SMOKE_TIMEOUT         seconds to wait for /api/v1/health (default 90)
#   SMOKE_SETTLE          seconds the container must stay up after the checks
#                         (default 5)
#   SMOKE_CONTAINER_NAME  container name (default sectorama-smoke-<pid>)

set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <image> <expected-version>" >&2
  exit 2
fi

image=$1
expected_version=$2
timeout=${SMOKE_TIMEOUT:-90}
settle=${SMOKE_SETTLE:-5}
container=${SMOKE_CONTAINER_NAME:-sectorama-smoke-$$}
base_url=http://127.0.0.1:8888
db_path=/data/sectorama.db

# On any non-zero exit, show what the app logged, then remove the container
# together with the anonymous volume its /data VOLUME created.
cleanup() {
  rc=$?
  if [ "$rc" -ne 0 ] && docker container inspect "$container" >/dev/null 2>&1; then
    echo "---- container logs ($container) ----" >&2
    docker logs "$container" >&2 || true
    echo "---- end of container logs ----" >&2
  fi
  docker rm -f -v "$container" >/dev/null 2>&1 || true
  exit "$rc"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

pass() {
  echo "ok: $*"
}

# GET a path from the app inside the container. busybox wget exits non-zero
# on connection errors and on HTTP 4xx/5xx responses.
http_get() {
  docker exec "$container" wget -qO- -T 10 "$base_url$1"
}

# Evaluate a JavaScript expression against the JSON document on stdin, bound
# to `v`, and print the result. Exits non-zero if stdin is not valid JSON.
json_eval() {
  docker exec -i "$container" node -e '
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => { input += chunk; });
    process.stdin.on("end", () => {
      let v;
      try { v = JSON.parse(input); } catch { process.exit(3); }
      process.stdout.write(String(new Function("v", "return (" + process.argv[1] + ");")(v)));
    });' "$1"
}

echo "Starting $image as $container (mock disks, no InfluxDB)"
# --pull never: test the image that was just built, never a registry copy.
docker run --detach --pull never --name "$container" \
  --env DISK_DISCOVERY_MOCK=true "$image" >/dev/null

# ── Wait for the health endpoint ─────────────────────────────────────────────
deadline=$(( $(date +%s) + timeout ))
health=
while :; do
  if [ "$(docker container inspect --format '{{.State.Running}}' "$container")" != "true" ]; then
    code=$(docker container inspect --format '{{.State.ExitCode}}' "$container")
    fail "container exited with code $code before /api/v1/health answered"
  fi
  if health=$(http_get /api/v1/health 2>/dev/null); then
    break
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    fail "/api/v1/health did not answer within ${timeout}s"
  fi
  sleep 2
done
pass "/api/v1/health answered"

# ── Environment ──────────────────────────────────────────────────────────────
container_env=$(docker exec "$container" env)
if grep -q '^INFLUXDB_' <<<"$container_env"; then
  fail "INFLUXDB_* variables are set inside the container; this test must run without InfluxDB"
fi

# ── Health payload ───────────────────────────────────────────────────────────
health_status=$(printf '%s' "$health" | json_eval 'v.status') \
  || fail "/api/v1/health did not return JSON: $health"
[ "$health_status" = "ok" ] \
  || fail "/api/v1/health reports status '$health_status', expected 'ok'"
pass "health status is ok"

# The health endpoint reports the release version from APP_VERSION. Before
# 0.1.0 it reports the build argument as given ("v0.1.0"); from 0.1.0 on,
# appVersion() drops a leading "v" that is followed by a digit ("0.1.0").
# Accept both forms until that change is on master, then require only the
# bare one.
bare_version=$expected_version
case $expected_version in
  v[0-9]*) bare_version=${expected_version#v} ;;
esac
expected_desc="'$expected_version'"
[ "$bare_version" = "$expected_version" ] || expected_desc="'$bare_version' or $expected_desc"

version=$(printf '%s' "$health" | json_eval 'v.version')
[ "$version" = "$expected_version" ] || [ "$version" = "$bare_version" ] \
  || fail "/api/v1/health reports version '$version', expected $expected_desc (the release version from the APP_VERSION build argument)"
pass "version is $version"

# ── Web UI ───────────────────────────────────────────────────────────────────
index=$(http_get /) || fail "GET / failed"
case $index in
  *'<div id="root">'*) ;;
  *) fail "GET / did not return the web UI's index.html" ;;
esac
case $index in
  *'/assets/'*) ;;
  *) fail "GET / returned an index.html without built /assets/ references" ;;
esac
pass "GET / serves the built web UI"

# ── API backed by SQLite ─────────────────────────────────────────────────────
disks=$(http_get /api/v1/disks) || fail "GET /api/v1/disks failed"
count=$(printf '%s' "$disks" | json_eval 'Array.isArray(v) ? v.length : -1') \
  || fail "GET /api/v1/disks did not return JSON: $disks"
[ "$count" -ge 1 ] \
  || fail "GET /api/v1/disks returned '$disks', expected a non-empty array of mock drives"
pass "GET /api/v1/disks lists $count drive(s)"

docker exec "$container" test -s "$db_path" \
  || fail "SQLite database not found (or empty) at $db_path"
pass "SQLite database is at $db_path"

# ── Still running ────────────────────────────────────────────────────────────
# The schedulers and background jobs start after the server listens, so a
# crash there can come after every check above has passed. Give them a moment,
# then make sure the process is still up and has not logged a fatal error.
sleep "$settle"
if [ "$(docker container inspect --format '{{.State.Running}}' "$container")" != "true" ]; then
  code=$(docker container inspect --format '{{.State.ExitCode}}' "$container")
  fail "container exited with code $code within ${settle}s after the checks passed"
fi
app_logs=$(docker logs "$container" 2>&1)
if grep -qF '[sectorama] Fatal error' <<<"$app_logs"; then
  fail "the app logged a fatal error"
fi
pass "still running ${settle}s later"

echo "Smoke test passed for $image"
