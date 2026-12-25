#!/bin/bash
# Runs on a remote machine: puts the sent code in place, then runs the sent
# command. `job.sh <token>`; the rest is in settings.sh (src/pack.ts). It
# reports on its own lines, "<<token word>>", which src/output.ts takes out
# again: slow, failed <why>, start, out-of-memory, exit <code>.
token=$1
# A session of its own, so the next job can end all of this one.
if [ "$2" != leads ]; then exec setsid --wait bash "$0" "$token" leads; fi

sent=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=/dev/null
. "$sent/settings.sh"
report() { printf '\n<<%s %s>>\n' "$token" "$1"; }
fail() { [ -z "$2" ] || tail -30 "$2"; report "failed $1"; exit 0; }

# In /tmp because Boat keeps it only while the same machine keeps running:
# after a move to another host these are gone, as they should be.
state=${ZEKE_REMOTE_TMP:-/tmp}
session_file=$state/zeke-remote.session
speed_file=$state/zeke-remote-speed
log=$state/zeke-remote.log

# One job at a time in the one checkout. A job whose sender went away may
# still be running, or still putting its code in place. The file stays after a
# job, because parts of one can outlive its shell.
exec 9>"$state/zeke-remote.lock"
if [ -s "$session_file" ]; then pkill -KILL -s "$(cat "$session_file")"; fi
flock -w 20 9 || fail "is still busy with another job"
echo $$ >"$session_file"
find "$(dirname "$sent")" -mindepth 1 -maxdepth 1 -type d ! -name "$(basename "$sent")" -exec rm -rf {} +

# Hosts are shared: 15 of the first 64 machines measured lost more than 30% of
# their time to others, and did a quarter of the work of the rest.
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
# Its background cleaning would hold the lock.
git config gc.auto 0
# Left by a git command that was killed; the lock above says none is running.
rm -f .git/index.lock .git/HEAD.lock .git/shallow.lock
if ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  git fetch -q --depth 1 "$repository" "$base" 2>"$log" ||
    { sleep 2; git fetch -q --depth 1 "$repository" "$base" 2>"$log"; } ||
    fail "could not fetch the code" "$log"
fi
{
  git checkout -q --force --detach "$base" && git reset -q --hard && git clean -fdq &&
    { [ ! -s "$sent/change.patch" ] || git apply --index --whitespace=nowarn "$sent/change.patch"; }
} 2>"$log" || fail "could not put the code in place" "$log"

installed=node_modules/.zeke-remote
wanted=$(git ls-files -s -- pnpm-lock.yaml pnpm-workspace.yaml '*package.json' patches | sha1sum)
if [ "$wanted" != "$(cat "$installed" 2>/dev/null)" ]; then
  # First: an install that stops halfway fits no lockfile.
  rm -f "$installed"
  if ! pnpm install --frozen-lockfile --prefer-offline >"$log" 2>&1; then
    if grep -qE 'ERR_PNPM_FETCH|ERR_PNPM_META_FETCH|ENOTFOUND|EAI_AGAIN|ECONNRE|ETIMEDOUT|ERR_SOCKET|ENOSPC' "$log"; then
      fail "could not download the dependencies" "$log"
    fi
    # The sent code is at fault, so this is the command's result, not the machine's.
    report start
    tail -30 "$log"
    report "exit 1"
    exit 0
  fi
  mkdir -p node_modules && echo "$wanted" >"$installed"
fi

if [ "$database" = yes ]; then
  wait "$database_pid" || fail "could not start Postgres" "$log.database"
fi
if [ "$memory_files" = yes ]; then export TMPDIR=/dev/shm; fi
# As pnpm does for a script here.
export PATH="$PWD/node_modules/.bin:$PATH"

memory_kills() { awk '$1 == "oom_kill" { print $2 }' /proc/vmstat; }
kills=$(memory_kills)
report start
started=$SECONDS
timeout -k 10 "$limit" bash "$sent/command.sh" </dev/null 9>&- &
command_pid=$!
wait "$command_pid"
code=$?
# `timeout` reports 137, as running out of memory does, when it had to kill.
[ $((SECONDS - started)) -lt "$limit" ] || code=124
kill -9 -- "-$command_pid" 2>/dev/null
# Boat downloads a container's image again at every wake, but keeps an unused one.
[ "$database" != yes ] || docker rm -f zeke-postgres >/dev/null 2>&1
[ "$(memory_kills)" = "$kills" ] || report out-of-memory
report "exit $code"
