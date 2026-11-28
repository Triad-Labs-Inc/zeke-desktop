#!/usr/bin/env bash
# Starts a packaged Zeke.app on a Mac and checks that it runs as the
# installed app: it is signed, stays up, starts its runner from inside the
# archive, holds its single-instance lock in its own data folder and not in
# a development run's, is the system's handler for its link scheme, and
# takes such a link without starting a second copy. Then it quits the app.
# The bundle id, the name and the scheme come from the app's Info.plist,
# which scripts/packaged-app-check.ts has already checked. The Packaged
# app workflow runs it on the arm64 app; run it on a Mac with the path of
# an app that `pnpm dist` built:
#
#   apps/desktop/scripts/packaged-app-launch-check.sh apps/desktop/dist/mac-arm64/Zeke.app
#
# It changes the computer's state: the app's data folder and Keychain item
# are created if missing. Do not point it at a Mac whose Zeke you use.
set -euo pipefail

app="${1:?Usage: packaged-app-launch-check.sh <path to Zeke.app>}"
info="$app/Contents/Info.plist"
plist_value() {
  /usr/libexec/PlistBuddy -c "Print :$1" "$info"
}
bundle_id="$(plist_value CFBundleIdentifier)"
app_name="$(plist_value CFBundleName)"
scheme="$(plist_value CFBundleURLTypes:0:CFBundleURLSchemes:0)"
support="$HOME/Library/Application Support"
# Chromium's ProcessSingleton names its lock `SingletonLock` in the
# user-data folder: a symlink to `<hostname>-<pid>`, a target that does not
# exist, so it is tested with -L, not -e.
lock_file="$support/$app_name/SingletonLock"
development_folder="$support/@zeke/desktop"
log_folder="$(mktemp -d)"

# The main process is named after the app; its helpers are
# "<name> Helper (...)".
main_process_count() {
  { pgrep -x "$app_name" || true; } | wc -l | tr -d " "
}

# The bundle id of the app macOS opens the scheme's links with, or nothing
# when no app claims them.
link_handler() {
  osascript -l JavaScript -e '
    function run([scheme]) {
      ObjC.import("AppKit");
      const url = $.NSURL.URLWithString(scheme + "://check");
      const handler = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL(url);
      return handler.isNil() ? "" : ObjC.unwrap($.NSBundle.bundleWithURL(handler).bundleIdentifier);
    }
  ' "$scheme"
}

app_output() {
  cat "$log_folder/stdout.log" "$log_folder/stderr.log" 2>/dev/null || true
}

fail() {
  echo "FAILED: $1"
  echo "--- the app's output ---"
  app_output
  pkill -TERM -x "$app_name" || true
  exit 1
}

if [ "$(main_process_count)" != "0" ]; then
  echo "A $app_name is already running; quit it first."
  exit 1
fi

development_folder_existed=false
[ -e "$development_folder" ] && development_folder_existed=true

echo "Signature:"
codesign -dv "$app" 2>&1 || fail "codesign cannot read the signature"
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
# The runner is a utility process, which writes to the main process's
# output by default (`stdio` is `inherit` in `utilityProcess.fork`), so
# its first log line reaches one of the files `open` connected.
grep -q "Runner started" "$log_folder/stdout.log" "$log_folder/stderr.log" 2>/dev/null ||
  fail "the runner did not log that it started"
echo "ok: the runner started"
[ -L "$lock_file" ] || fail "$lock_file does not exist"
echo "ok: the app holds its single-instance lock in $lock_file"

handler="$(link_handler)" || fail "could not ask macOS which app opens $scheme:// links"
[ "$handler" = "$bundle_id" ] || fail "$scheme:// links open with '$handler', not $bundle_id"
echo "ok: macOS opens $scheme:// links with $bundle_id"

open "$scheme://invite#code=check"
sleep 5
[ "$(main_process_count)" = "1" ] || fail "a $scheme:// link changed the number of $app_name processes"
echo "ok: after a $scheme:// link there is still one $app_name process"

echo "Quitting"
pkill -TERM -x "$app_name"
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
echo "--- the app's output ---"
app_output
echo "Launch check passed."
