#!/usr/bin/env bash
# Checks a release build before anything is uploaded, and finishes the
# DMGs. The release workflow runs it on macOS after
# `pnpm --filter @zeke/desktop dist` built with a Developer ID:
#
#   apps/desktop/scripts/release-verify.sh <version> apps/desktop/dist
#
# - Both apps, and the app inside each update archive (what installed apps
#   install), are signed with a Developer ID Application certificate of the
#   expected team, verify strictly, are accepted by Gatekeeper as notarised
#   Developer ID, carry a stapled ticket, and pass
#   `packaged-app-check.ts --signed` (the hardened runtime, the
#   entitlements, the contents); the archived apps are this version.
# - Each DMG is notarised and stapled here (electron-builder signs it but
#   notarises only the app), then checked the same way.
#
# The workflow then starts the arm64 app with packaged-app-launch-check.sh,
# in a step of its own once the API key file is deleted, so the app never
# runs with a secret in its environment or on the disk.
#
# Needs in the environment: APPLE_TEAM_ID (the team the certificate must
# belong to; it is never printed), and APPLE_API_KEY_FILE, APPLE_API_KEY_ID
# and APPLE_API_ISSUER (the App Store Connect API key notarytool uses).
set -euo pipefail

usage="Usage: release-verify.sh <version> <dist folder>"
version="${1:?$usage}"
dist="${2:?$usage}"
: "${APPLE_TEAM_ID:?APPLE_TEAM_ID is not set}"
: "${APPLE_API_KEY_FILE:?APPLE_API_KEY_FILE is not set}"
: "${APPLE_API_KEY_ID:?APPLE_API_KEY_ID is not set}"
: "${APPLE_API_ISSUER:?APPLE_API_ISSUER is not set}"
scripts="$(cd "$(dirname "$0")" && pwd)"

# Signed by Apple's Developer ID chain, with a Developer ID Application
# leaf certificate (the two Apple extension OIDs Gatekeeper's Developer ID
# rule tests), of the expected team. `codesign --test-requirement` checks
# it against the signature itself, not against text it prints.
developer_id="anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"$APPLE_TEAM_ID\""

fail() {
  echo "::error::$1"
  exit 1
}

# Fails unless Gatekeeper accepts `path` as notarised Developer ID. spctl
# prints its verdict on standard error; its `origin=` line names the team,
# so only the verdict is shown.
check_gatekeeper() {
  local path="$1"
  shift
  local assessment
  assessment="$(spctl --assess -vv "$@" "$path" 2>&1)" ||
    fail "Gatekeeper rejects $path: $(grep -v '^origin=' <<<"$assessment")"
  grep -qx "source=Notarized Developer ID" <<<"$assessment" ||
    fail "Gatekeeper does not accept $path as notarised Developer ID: $(grep -v '^origin=' <<<"$assessment")"
  echo "ok: Gatekeeper accepts $path as notarised Developer ID"
}

# The signature checks every published file gets.
check_signature() {
  local path="$1"
  shift
  codesign --verify --strict --verbose=2 "$@" "$path" 2>&1 ||
    fail "the signature of $path does not verify"
  codesign --verify --strict "$@" --test-requirement="=$developer_id" "$path" ||
    fail "$path is not signed with a Developer ID Application certificate of the expected team"
  echo "ok: $path is signed with the expected team's Developer ID"
}

check_app() {
  local app="$1"
  echo "Checking $app"
  check_signature "$app" --deep
  check_gatekeeper "$app" --type execute
  xcrun stapler validate -q "$app" || fail "$app has no valid stapled ticket"
  echo "ok: $app has a stapled ticket"
  node "$scripts/packaged-app-check.ts" --signed "$app" || fail "the packaged app check failed for $app"
}

# The app inside an update archive, unpacked as Squirrel.Mac unpacks it.
# First its listing: macOS `unzip -Z` prints a control character in a name
# as `^` and a letter, and DEL or a C1 control as `?`, so installed apps
# refuse an archive with a `^`, a `?` or a backslash in any entry name, and
# this refuses to publish one.
check_update_archive() {
  local archive="$1"
  local folder names
  names="$(/usr/bin/unzip -Z1 "$archive")" || fail "could not list the entries of $archive"
  case "$names" in
    *'^'* | *'?'* | *'\'*) fail "$archive has an entry name with ^, ? or a backslash: every installed app would refuse this archive" ;;
  esac
  folder="$(mktemp -d)"
  echo "Unpacking $archive"
  ditto -x -k "$archive" "$folder"
  local app="$folder/$app_bundle"
  local archived_version
  archived_version="$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$app/Contents/Info.plist")"
  [ "$archived_version" = "$version" ] ||
    fail "$archive holds version $archived_version, not $version"
  echo "ok: $archive holds version $version"
  check_app "$app"
  rm -rf "$folder"
}

# Notarises and staples a DMG, then checks it. notarytool's exit status
# alone does not say the submission was accepted, so its status is read.
notarise_disk_image() {
  local image="$1"
  local result
  echo "Notarising $image (this waits for Apple)"
  result="$(xcrun notarytool submit "$image" \
    --key "$APPLE_API_KEY_FILE" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" \
    --wait --timeout 1h --output-format json)" || fail "notarytool failed for $image (see its output above)"
  local status id
  status="$(plutil -extract status raw -o - - <<<"$result")"
  id="$(plutil -extract id raw -o - - <<<"$result")"
  if [ "$status" != "Accepted" ]; then
    xcrun notarytool log "$id" \
      --key "$APPLE_API_KEY_FILE" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" || true
    fail "Apple did not accept $image (status: $status, submission $id)"
  fi
  echo "ok: Apple notarised $image (submission $id)"
  xcrun stapler staple -q "$image" || fail "could not staple the ticket to $image"
}

check_disk_image() {
  local image="$1"
  echo "Checking $image"
  check_signature "$image"
  check_gatekeeper "$image" --type open --context context:primary-signature
  xcrun stapler validate -q "$image" || fail "$image has no valid stapled ticket"
  echo "ok: $image has a stapled ticket"
}

# The built apps, then the DMGs and update archives, named as
# `release-rules.ts` names them, and the app's folder name in an archive.
binaries="$(node "$scripts/release-feed.ts" binaries "$version" "$dist")"
app_bundle="$(node "$scripts/release-feed.ts" app-bundle)"

# The list is read on descriptor 3, so no command in the loop can consume it.
while IFS=$'\t' read -r kind file <&3; do
  case "$kind" in
    app) check_app "$file" ;;
    updateArchive) check_update_archive "$file" ;;
    diskImage)
      notarise_disk_image "$file"
      check_disk_image "$file"
      ;;
    *) fail "unknown kind of release file '$kind'" ;;
  esac
done 3<<<"$binaries"
echo "Release $version verified."
