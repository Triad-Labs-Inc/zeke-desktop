#!/usr/bin/env bash
# Withdraws the newest release by putting an earlier version's copy of the
# feed (`Zeke-<version>-mac.yml`, which exists only for a version a later
# release replaced: the header of release-upload.sh) back as the feed every
# installed app reads. You can go back only to a version that was live and
# has no withdrawal marker (what one is: `macReleaseFiles.withdrawnMarker`
# in packages/shared/src/desktopDownloads.ts). In this order, it:
#
# 1. lists the bucket's keys of every version's files, markers included;
# 2. refuses unless the copy is exactly that version's feed, the version is
#    lower than the one published now, the bucket holds no marker for it,
#    and the public address serves every update archive the copy names
#    with the SHA-512 and size the copy states;
# 3. writes a marker, only if absent, for every version above it up to the
#    live one that has a file in the bucket: the version withdrawn and
#    every version skipped over; then checks that the public address
#    serves each;
# 4. replaces the feed with the copy, and reads it back.
#
# A run that stops after step 3 leaves the version still live marked as
# withdrawn while the feed still offers it: installed apps already refuse
# it, and a withdrawal never goes back to it. Run the withdrawal again to
# finish it. The Withdraw release workflow runs it:
#
#   apps/desktop/scripts/release-withdraw.sh <version to go back to>
#
# The environment is release-r2.sh's.
set -euo pipefail

version="${1:?Usage: release-withdraw.sh <version to go back to>}"
scripts="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=release-r2.sh
. "$scripts/release-r2.sh"

work="$(mktemp -d)"
listing="$work/versioned-keys.json"
copy="$work/copy.yml"
current="$work/current.yml"
marker="$work/marker.txt"

list_keys "$(node "$scripts/release-feed.ts" versioned-prefix)" "$listing"
sources="$(node "$scripts/release-feed.ts" withdrawal-sources "$version")"
IFS=$'\t' read -r copy_key feed_url <<<"$sources"
get_object "$copy_key" "$copy"
curl --fail --silent --show-error --max-time 30 --output "$current" "$feed_url"
markers="$(node "$scripts/release-feed.ts" withdrawal "$version" "$copy" "$current" "$listing" "$marker")"
feed_upload="$(node "$scripts/release-feed.ts" feed-upload "$version" "$copy")"
write_markers "$markers"
replace_feed "$feed_upload"
echo "The feed offers version $version again."
