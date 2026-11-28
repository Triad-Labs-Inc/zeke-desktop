#!/usr/bin/env bash
# Starts a packaged Zeke.app on a Mac and checks that it runs as the
# installed app: it stays up, keeps its data in its own folder, takes a
# zeke-desktop:// link without starting a second copy, and is signed. Then
# it quits the app. The packaged-app workflow runs it on the arm64 app;
# run it on a Mac with the path of an app that `pnpm dist` built:
#
#   apps/desktop/scripts/packaged-app-launch-check.sh apps/desktop/dist/mac-arm64/Zeke.app
#
# It changes the computer's state: the app's data folder and Keychain item
# are created if missing. Do not point it at a Mac whose Zeke you use.
set -euo pipefail

app="${1:?Usage: packaged-app-launch-check.sh <path to Zeke.app>}"
data_folder="$HOME/Library/Application Support/Zeke"
log_folder="$(mktemp -d)"

# The main process is named Zeke; its helpers are "Zeke Helper (...)".
main_process_count() {
  { pgrep -x Zeke || true; } | wc -l | tr -d " "
}

fail() {
  echo "FAILED: $1"
  echo "--- the app's output ---"
  cat "$log_folder/stdout.log" "$log_folder/stderr.log" 2>/dev/null || true
  pkill -TERM -x Zeke || true
  exit 1
}

if [ "$(main_process_count)" != "0" ]; then
  echo "A Zeke is already running; quit it first."
  exit 1
fi

echo "Signature:"
codesign -dv "$app" 2>&1
codesign --verify --deep --strict --verbose=2 "$app" 2>&1 || fail "the signature does not verify"

echo "Starting $app"
open --stdout "$log_folder/stdout.log" --stderr "$log_folder/stderr.log" "$app"
for _ in $(seq 1 30); do
  [ "$(main_process_count)" = "1" ] && break
  sleep 1
done
[ "$(main_process_count)" = "1" ] || fail "the app did not start"

# Long enough for a crash at start-up to show.
sleep 15
[ "$(main_process_count)" = "1" ] || fail "the app did not stay up"
echo "ok: the app is still running"
[ -d "$data_folder" ] || fail "$data_folder does not exist"
echo "ok: the app keeps its data in $data_folder"

open "zeke-desktop://invite#code=check"
sleep 5
[ "$(main_process_count)" = "1" ] || fail "a zeke-desktop:// link changed the number of Zeke processes"
echo "ok: a zeke-desktop:// link went to the running app, with one Zeke process"

echo "Quitting"
pkill -TERM -x Zeke
for _ in $(seq 1 15); do
  [ "$(main_process_count)" = "0" ] && break
  sleep 1
done
[ "$(main_process_count)" = "0" ] || fail "the app did not quit"
echo "Launch check passed."
