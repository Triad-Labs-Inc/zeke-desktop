#!/bin/bash
# Runs on a remote machine: puts the sent code in place, then runs the sent
# command. `job.sh <token>`; the rest is in settings.sh (src/pack.ts). It
# reports on its own lines, "<<token word>>", which src/output.ts takes out
# again: slow, failed <why>, start, exit <code>.
sent=$(cd "$(dirname "$0")" && pwd)
token=$1
# shellcheck source=/dev/null
. "$sent/settings.sh"
report() { printf '\n<<%s %s>>\n' "$token" "$1"; }
fail() { [ -z "$2" ] || tail -30 "$2"; report "failed $1"; exit 0; }

# In /tmp because Boat keeps it only while the same machine keeps running:
# after a move to another host both files are gone, as they should be.
state=${ZEKE_REMOTE_TMP:-/tmp}
pid_file=$state/zeke-remote.pid
speed_file=$state/zeke-remote-speed
log=$state/zeke-remote.log

# A job whose sender went away may still be running.
if [ -f "$pid_file" ]; then
  kill -9 -- "-$(cat "$pid_file")" 2>/dev/null
  rm -f "$pid_file"
fi

if [ ! -f "$speed_file" ]; then
  stolen=$(node "$sent/speed.mjs" 2>/dev/null)
  if [ "${stolen:-0}" -gt 30 ] && [ "$any_speed" != yes ]; then report slow; exit 0; fi
  echo "${stolen:-0}" >"$speed_file"
fi

export CI=true NO_COLOR=1 TURBO_TELEMETRY_DISABLED=1

# The same Postgres as docker-compose.yml, with its data in memory as in CI.
start_database() {
  for _ in $(seq 30); do docker info >/dev/null 2>&1 && break; sleep 1; done
  docker rm -f zeke-postgres >/dev/null 2>&1
  docker run -d --name zeke-postgres -p 127.0.0.1:54320:5432 \
    -e POSTGRES_USER=zeke_desktop -e POSTGRES_PASSWORD=local-dev-only -e POSTGRES_DB=zeke_desktop \
    --tmpfs /var/lib/postgresql:rw,size=2g postgres:18-alpine || return 1
  for _ in $(seq 60); do
    docker exec zeke-postgres pg_isready -h 127.0.0.1 -U zeke_desktop -d zeke_desktop && return 0
    sleep 1
  done
  return 1
}
if [ "$database" = yes ]; then
  start_database >"$log.database" 2>&1 &
  database_pid=$!
fi

mkdir -p "$HOME/zeke" && cd "$HOME/zeke" && git init -q 2>"$log" || fail "could not make the checkout" "$log"
if ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  git fetch -q --depth 1 "$repository" "$base" 2>"$log" ||
    { sleep 2; git fetch -q --depth 1 "$repository" "$base" 2>"$log"; } ||
    fail "could not fetch the code" "$log"
fi
{
  git checkout -q --force --detach "$base" && git reset -q --hard && git clean -fdq &&
    { [ ! -s "$sent/change.patch" ] || git apply --index --whitespace=nowarn "$sent/change.patch"; }
} 2>"$log" || fail "could not put the code in place" "$log"

wanted=$(git ls-files -s -- pnpm-lock.yaml pnpm-workspace.yaml '*package.json' patches | sha1sum)
if [ "$wanted" != "$(cat node_modules/.zeke-remote 2>/dev/null)" ]; then
  if ! pnpm install --frozen-lockfile --prefer-offline >"$log" 2>&1; then
    # The sent code can be at fault, so this is the command's result, not the machine's.
    report start
    tail -30 "$log"
    report "exit 1"
    exit 0
  fi
  mkdir -p node_modules && echo "$wanted" >node_modules/.zeke-remote
fi

if [ "$database" = yes ]; then
  wait "$database_pid" || fail "Postgres did not start" "$log.database"
fi
if [ "$memory_files" = yes ]; then export TMPDIR=/dev/shm; fi

cd "$HOME/zeke/$folder" || fail "the folder $folder is missing"
report start
setsid timeout -k 10 "$limit" bash "$sent/command.sh" </dev/null &
command_pid=$!
echo "$command_pid" >"$pid_file"
started=$SECONDS
wait "$command_pid"
code=$?
# `timeout` reports 137, as running out of memory does, when it had to kill.
[ $((SECONDS - started)) -lt "$limit" ] || code=124
kill -9 -- "-$command_pid" 2>/dev/null
rm -f "$pid_file"
# Boat downloads a container's image again at every wake, but keeps an unused one.
[ "$database" != yes ] || docker rm -f zeke-postgres >/dev/null 2>&1
report "exit $code"
