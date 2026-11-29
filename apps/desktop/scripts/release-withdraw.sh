#!/usr/bin/env bash
# Withdraws a version, in one of two ways (what a withdrawal marker is:
# `macReleaseFiles.withdrawnMarker` in packages/shared/src/desktopDownloads.ts).
#
# `go-back <version>` withdraws the newest release by putting an earlier
# version's copy of the feed (`Zeke-<version>-mac.yml`, which exists only
# for a version a later release replaced: the header of release-upload.sh)
# back as the feed every installed app reads. You can go back only to a
# version that was live and has no withdrawal marker. In this order, it:
#
# 1. lists the bucket's keys of every version's files, markers included;
# 2. refuses unless the copy is exactly that version's feed, the version is
#    lower than the one published now, and the bucket holds no marker for
#    it; then fetches every update archive the copy names as installed
#    apps' client asks for it (`fetch_public` in release-r2.sh, as a
#    release checks its own), and refuses unless each arrives with the
#    SHA-512 and size the copy states, in a form installed apps let
#    through while downloading it from the copy (`responseLimit` in
#    src/main/updates/updateRules.ts): every installed app would cancel any
#    other answer. The current feed is read only to learn its version, so
#    it needs only a 200 and a feed the release can read, not an installed
#    app's framing: a release whose read-back of the feed failed on its
#    framing must still be withdrawable;
# 3. writes a marker, only if absent, for every version above it up to the
#    live one that has a file in the bucket: the version withdrawn and
#    every version skipped over; then checks that the public address
#    serves each;
# 4. replaces the feed with the copy, and reads it back.
#
# A run that stops after step 3 leaves the version still live marked as
# withdrawn while the feed still offers it: installed apps already refuse
# it, and a withdrawal never goes back to it. Run the withdrawal again to
# finish it.
#
# `mark <version>` writes the marker of one version and never touches the
# feed: for a release stopped on purpose after its files were uploaded,
# which no release marks until a later one leaps over it (and none at all
# while no feed is published), and for an emergency: a version the feed
# names that must stop at once, such as a stopped build someone with the
# upload token announced. It lists the bucket's keys, refuses a version
# the bucket holds no file of, writes the marker only if absent, and
# checks that the public address serves it. It does not depend on the
# feed, which that same token can rewrite: installed apps ask for the
# marker before every download and at Restart. It reads nothing from the
# server before the marker is written, so a slow or unreachable server
# cannot delay it. Only then does it read the feed, and warn when the feed
# names the marked version that the feed must still be repaired, with
# `go-back` or a new release; that read cannot fail the run, and a run
# cancelled during it leaves the marker written. A version marked already
# is left as it is.
#
# Neither action touches the release notes (`release-notes.json`): they
# may still hold the version withdrawn, but every reader shows only the
# versions up to the one the feed names or the one running, so its notes
# show only on a Mac that already runs it.
#
# The Withdraw release workflow runs it:
#
#   apps/desktop/scripts/release-withdraw.sh go-back|mark <version>
#
# The environment is release-r2.sh's.
set -euo pipefail

usage="Usage: release-withdraw.sh go-back|mark <version>"
action="${1:?$usage}"
version="${2:?$usage}"
scripts="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=release-r2.sh
. "$scripts/release-r2.sh"

case "$action" in
  go-back | mark) ;;
  *)
    echo "::error::Unknown action '$action'. $usage"
    exit 2
    ;;
esac

work="$r2_temp"
listing="$work/versioned-keys.json"
marker="$work/marker.txt"

list_keys "$(node "$scripts/release-feed.ts" versioned-prefix)" "$listing"
case "$action" in
  go-back)
    copy="$work/copy.yml"
    current="$work/current.yml"
    sources="$(node "$scripts/release-feed.ts" withdrawal-sources "$version")"
    IFS=$'\t' read -r copy_key feed_url <<<"$sources"
    get_object "$copy_key" "$copy"
    fetch_public GET "$feed_url" "$current" "$current.headers"
    node "$scripts/release-feed.ts" served-status "$feed_url" "$current.headers"
    downloads="$(node "$scripts/release-feed.ts" withdrawal-downloads "$version" "$copy" "$current" "$listing" "$work")"
    # Read on descriptor 3, so no command in the loop can consume the list.
    while IFS=$'\t' read -r url body headers <&3; do
      echo "Fetching $url as installed apps do"
      fetch_public GET "$url" "$body" "$headers"
    done 3<<<"$downloads"
    markers="$(node "$scripts/release-feed.ts" withdrawal "$version" "$copy" "$current" "$listing" "$marker" "$work")"
    feed_upload="$(node "$scripts/release-feed.ts" feed-upload "$version" "$copy")"
    write_markers "$markers"
    replace_feed "$feed_upload"
    echo "The feed offers version $version again."
    ;;
  mark)
    markers="$(node "$scripts/release-feed.ts" mark "$version" "$listing" "$marker")"
    write_markers "$markers"
    echo "Version $version is marked withdrawn: no installed app takes it."
    # Advisory only: the marker is written whatever this says.
    node "$scripts/release-feed.ts" mark-notice "$version" || true
    ;;
esac
