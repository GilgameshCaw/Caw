#!/usr/bin/env bash
# Run as a regular Linux user with the CLI dependencies, PostgreSQL and PM2 installed:
# pg_virtualenv bash cli/test/update-resume.integration.sh
set -eu

if test "$(id -u)" = 0; then
  echo 'Run this test as a non-root user.' >&2
  exit 1
fi

cli=$(realpath "${1:-$(dirname "$0")/../bin/caw.js}")
case "$(psql -X -Atqc 'SHOW hba_file')" in
  */regress*/pg_hba.conf) ;;
  *) echo 'Run this test inside pg_virtualenv.' >&2; exit 1 ;;
esac

fixture=$(mktemp -d)
export GIT_CONFIG_GLOBAL="$fixture/gitconfig" PM2_HOME="$fixture/pm2"
cleanup() {
  pm2 kill >/dev/null 2>&1 || true
  rm -rf -- "$fixture"
}
trap cleanup EXIT
cd "$fixture"

psql -X -q -v ON_ERROR_STOP=1 -c 'CREATE TABLE "UpdateResumeFixture" (id integer PRIMARY KEY)'
git init -q -b master origin
git -C origin config user.name 'CAW Test'
git -C origin config user.email test@example.test
mkdir -p origin/client/prisma
cat > origin/client/prisma/schema.prisma <<'PRISMA'
model UpdateResumeFixture {
  id Int @id
  requiredFlag Boolean
}
PRISMA
port=$(node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
cat > http.cjs <<'JS'
const http = require('node:http')
const { existsSync } = require('node:fs')
http.createServer((req, res) => {
  const expected = existsSync(__dirname + '/legacy-api') ? '/api/health' : '/api/ready'
  res.writeHead(req.url === expected ? 200 : 404)
  res.end(String(process.pid))
}).listen(Number(process.argv[2]), '127.0.0.1')
JS
printf 'module.exports={apps:[{"name":"caw-server-update-resume-test","script":"%s/http.cjs","args":["%s"]}]}\n' "$fixture" "$port" > origin/ecosystem.config.cjs
printf '[{"service":"Api","config":{"port":%s}}]\n' "$port" > origin/client/config.json
git -C origin add .
git -C origin commit -qm base
git clone -q origin installed
base=$(git -C installed rev-parse HEAD)
printf 'Test update\n' > origin/README.md
git -C origin add README.md
git -C origin commit -qm update
target=$(git -C origin rev-parse HEAD)
node - <<'JS'
const url = new URL('postgresql://127.0.0.1/')
url.port = process.env.PGPORT
url.username = process.env.PGUSER
url.password = process.env.PGPASSWORD
url.pathname = '/' + process.env.PGDATABASE
require('node:fs').writeFileSync('installed/client/.env', 'DATABASE_URL=' + url.href + '\n', { mode: 0o600 })
JS

pm2 start installed/ecosystem.config.cjs > pm2-start.log 2>&1
api_pid() { curl -fsS --max-time 2 "http://127.0.0.1:$port/api/ready"; }
for _ in {1..30}; do
  if api_pid > pid-before 2>/dev/null; then break; fi
  sleep 0.3
done
test -s pid-before

update() {
  exit_code=0
  node "$cli" update --yes --dir "$fixture/installed" "${@:2}" > "$1.log" 2>&1 || exit_code=$?
}
pending=installed/.git/caw-update-pending
update first --allow-legacy-health
test "$exit_code" = 1
test "$(git -C installed rev-parse HEAD)" = "$target"
grep 'UpdateResumeFixture.requiredFlag' first.log

update retry --allow-legacy-health
if test "$exit_code" != 1; then
  echo "Expected retry to fail schema verification, got exit code $exit_code." >&2
  cat retry.log >&2
  exit 1
fi
grep 'Resuming unfinished update' retry.log
grep 'UpdateResumeFixture.requiredFlag' retry.log
test "$(cat "$pending")" = "$base"
test "$(api_pid)" = "$(cat pid-before)"

psql -X -q -v ON_ERROR_STOP=1 -c 'ALTER TABLE "UpdateResumeFixture" ADD COLUMN "requiredFlag" boolean'
update recovered
test "$exit_code" = 0
grep 'Schema verified' recovered.log
grep '/api/ready returned HTTP 200' recovered.log
test ! -e "$pending"
after_pid=$(api_pid)
test "$after_pid" != "$(cat pid-before)"

update current
test "$exit_code" = 0
grep 'Already at latest' current.log
test "$(api_pid)" = "$after_pid"
touch legacy-api
printf 'Second test update\n' > origin/README.md
git -C origin add README.md
git -C origin commit -qm legacy-update
update legacy --allow-legacy-health
test "$exit_code" = 0
grep 'Schema verified' legacy.log
grep 'legacy API /api/health returned HTTP 200, liveness only' legacy.log
echo 'Update retry integration test passed.'

rm legacy-api
before_build_pid=$(api_pid)
previous=$(git -C installed rev-parse HEAD)
mkdir -p origin/client/src/services/FrontEnd
echo 'frontend change' > origin/client/src/services/FrontEnd/fixture.txt
git -C origin add client/src/services/FrontEnd/fixture.txt
git -C origin commit -qm frontend-update
git -C installed pull -q --ff-only
printf '%s\n' "$previous" > "$pending"

# Hold the first build open until the other CLI has attempted to resume.
export CAW_PREBUILD_STOP_CONTAINERS=
export TEST_BUILD_LOG="$fixture/build.log" TEST_RELEASE="$fixture/release-build"
mkdir "$fixture/bin"
export PATH="$fixture/bin:$PATH"
cat > "$fixture/bin/yarn" <<'YARN'
#!/bin/sh
set -eu
test "$1" = build
echo entered >> "$TEST_BUILD_LOG"
for i in $(seq 1 60); do
  if test -e "$TEST_RELEASE"; then exit "${TEST_BUILD_EXIT:-0}"; fi
  sleep 0.5
done
exit 77
YARN
chmod +x "$fixture/bin/yarn"
TEST_BUILD_EXIT=42 node "$cli" update --yes --dir "$fixture/installed" > concurrent-first.log 2>&1 &
first_update=$!
for _ in {1..60}; do
  if test -s "$TEST_BUILD_LOG"; then break; fi
  sleep 0.5
done
test -s "$TEST_BUILD_LOG"
node "$cli" update --yes --dir "$fixture/installed" > concurrent-second.log 2>&1 &
second_update=$!
for _ in {1..60}; do
  if ! kill -0 "$second_update" 2>/dev/null || test "$(wc -l < "$TEST_BUILD_LOG")" -gt 1; then break; fi
  sleep 0.5
done
touch "$TEST_RELEASE"
first_exit=0
second_exit=0
wait "$first_update" || first_exit=$?
wait "$second_update" || second_exit=$?
if test "$(wc -l < "$TEST_BUILD_LOG")" != 1; then
  echo 'Both update processes entered the frontend build.' >&2
  exit 1
fi
test "$first_exit" = 1
grep 'Frontend build failed' concurrent-first.log
test "$second_exit" = 1
grep 'Another caw update is already running' concurrent-second.log
test "$(cat "$pending")" = "$previous"
test "$(api_pid)" = "$before_build_pid"

update unlocked
test "$exit_code" = 0
grep 'Frontend built' unlocked.log
grep '/api/ready returned HTTP 200' unlocked.log
test "$(wc -l < "$TEST_BUILD_LOG")" = 2
test "$(api_pid)" != "$before_build_pid"
test ! -e "$pending"
echo 'Concurrent update blocked; following update resumed after the build failure.'
