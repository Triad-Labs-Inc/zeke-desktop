#!/usr/bin/env bash
# Starts a packaged Zeke.app on a Mac and checks that it runs as the
# installed app: it is signed, stays up, holds its single-instance lock in
# its own data folder and not in a development run's, is the system's
# handler for zeke-desktop:// links, and takes such a link without starting
# a second copy. Then it quits the app. The packaged-app workflow runs it on
# the arm64 app; run it on a Mac with the path of an app that `pnpm dist`
# built:
#
#   apps/desktop/scripts/packaged-app-launch-check.sh apps/desktop/dist/mac-arm64/Zeke.app
#
# It changes the computer's state: the app's data folder and Keychain item
# are created if missing. Do not point it at a Mac whose Zeke you use.
set -euo pipefail

app="${1:?Usage: packaged-app-launch-check.sh <path to Zeke.app>}"
bundle_id="so.zeke.desktop"
support="$HOME/Library/Application Support"
# Chromium's ProcessSingleton names its lock `SingletonLock` in the
# user-data folder: a symlink to `<hostname>-<pid>`, a target that does not
# exist, so it is tested with -L, not -e.
lock_file="$support/Zeke/SingletonLock"
development_folder="$support/@zeke/desktop"
log_folder="$(mktemp -d)"

# The main process is named Zeke; its helpers are "Zeke Helper (...)".
main_process_count() {
  { pgrep -x Zeke || true; } | wc -l | tr -d " "
}

# The bundle id of the app macOS opens zeke-desktop:// links with, or
# nothing when no app claims them.
link_handler() {
  osascript -l JavaScript -e '
    ObjC.import("AppKit");
    const url = $.NSURL.URLWithString("zeke-desktop://check");
    const handler = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL(url);
    handler.isNil() ? "" : ObjC.unwrap($.NSBundle.bundleWithURL(handler).bundleIdentifier);
  '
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

development_folder_existed=false
[ -e "$development_folder" ] && development_folder_existed=true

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
[ -L "$lock_file" ] || fail "$lock_file does not exist"
echo "ok: the app holds its single-instance lock in $lock_file"

handler="$(link_handler)"
[ "$handler" = "$bundle_id" ] || fail "zeke-desktop:// links open with '$handler', not $bundle_id"
echo "ok: macOS opens zeke-desktop:// links with $bundle_id"

open "zeke-desktop://invite#code=check"
sleep 5
[ "$(main_process_count)" = "1" ] || fail "a zeke-desktop:// link changed the number of Zeke processes"
echo "ok: after a zeke-desktop:// link there is still one Zeke process"

echo "Quitting"
pkill -TERM -x Zeke
for _ in $(seq 1 15); do
  [ "$(main_process_count)" = "0" ] && break
  sleep 1
done
[ "$(main_process_count)" = "0" ] || fail "the app did not quit"

if [ "$development_folder_existed" = true ]; then
  echo "note: $development_folder existed before the start, so it proves nothing here"
else
  [ ! -e "$development_folder" ] || fail "the app created a development run's folder, $development_folder"
  echo "ok: the app did not create a development run's folder"
fi
echo "Launch check passed."
