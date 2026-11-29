#!/usr/bin/env bash
# Publishes a release that release-verify.sh checked, in this order:
#
# 1. lists the bucket's keys of every version's files (withdrawal markers
#    included) and refuses unless this version is higher than every
#    version that has one: a version released, withdrawn or partly
#    uploaded keeps its files for ever, and a Mac that installed it takes
#    only a higher version;
# 2. uploads the DMGs and the update archives, each only if absent;
# 3. reads each back from the public address and compares its SHA-256, so
#    the feed never names a file the server cannot serve, and refuses an
#    update archive that installed apps would cancel while downloading it
#    from this release's feed (compressed, or without a declared length
#    within its size: `responseLimit` in src/main/updates/updateRules.ts):
#    this is
#    before the feed moves, so such an archive is never announced (the
#    feed's own answer is checked the same way in step 7, after it is
#    replaced: a refusal there fails the run loudly with the feed already
#    moved, and the next release or a withdrawal replaces it);
# 4. reads the public feed, the one installed apps are served now, and
#    refuses unless this version is higher than the one it names (a re-run
#    of an old run after a newer release must not move the feed back: only
#    a withdrawal may);
# 5. writes a withdrawal marker, only if absent, for every version the
#    listing of step 1 holds above the live one and below this one, and
#    checks that the public address serves each: such a version's files
#    were uploaded by a run that stopped before its step 7, so it never
#    went live, and once this release is out it must never be installed
#    (what a marker is: `macReleaseFiles.withdrawnMarker` in
#    packages/shared/src/desktopDownloads.ts; the rule: `leaptOverMarkers`
#    in release-markers.ts); with no feed published it marks nothing, since
#    a missing feed may be a pause, not a first release, and every version
#    the bucket holds is below this one, so no app that runs this release
#    or a later one is ever offered one of them;
# 6. saves the live feed's exact bytes, read in step 4, as the outgoing
#    version's copy of the feed (`Zeke-<that version>-mac.yml`), only if
#    absent, and reads it back; a copy already there is fine when it holds
#    the same bytes (a run that stopped after saving it, or a version live
#    again after a withdrawal, saved it from this same feed), and any
#    other copy stops the release before the feed changes; with no feed
#    published yet there is nothing to save;
# 7. replaces the feed every installed app reads, and reads it back.
#
# This is the one place that says when a copy of the feed exists; the
# other scripts point here. A release never writes a copy of its own feed,
# and a withdrawal writes none. A copy of a version exists only because
# that version was the live feed when a later release replaced it (or a
# run about to replace it stopped after step 6), so a withdrawal can go
# back only to a version that really was live, and never to one with a
# marker. A run that fails before step 7 leaves installed apps offered the
# previous version. Once a file of its version is uploaded, that version
# can never be released again (its files stay, and step 1 and
# release-check.ts refuse it), so the next try needs a new version, and
# the release of that one marks it in step 5. A run stopped on purpose
# (a defect found) is marked at once instead, by the Withdraw release
# workflow's `mark` action (release-withdraw.sh). The release workflow
# runs it:
#
#   apps/desktop/scripts/release-upload.sh <version> <dist folder> <published feed>
#
# The environment is release-r2.sh's.
set -euo pipefail

version="${1:?Usage: release-upload.sh <version> <dist folder> <published feed>}"
dist="${2:?Usage: release-upload.sh <version> <dist folder> <published feed>}"
feed="${3:?Usage: release-upload.sh <version> <dist folder> <published feed>}"
scripts="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=release-r2.sh
. "$scripts/release-r2.sh"

work="$r2_temp"
listing="$work/versioned-keys.json"
outgoing_feed="$work/outgoing-feed.yml"
marker="$work/marker.txt"

binary_uploads="$(node "$scripts/release-feed.ts" binary-uploads "$version" "$dist")"
feed_upload="$(node "$scripts/release-feed.ts" feed-upload "$version" "$feed")"
list_keys "$(node "$scripts/release-feed.ts" versioned-prefix)" "$listing"
node "$scripts/release-feed.ts" check-above-bucket "$version" "$listing"
upload_new_files "$binary_uploads" "$feed"
outgoing_upload="$(node "$scripts/release-feed.ts" outgoing-feed "$version" "$outgoing_feed")"
# outgoing-feed left its file empty when no feed is published.
markers="$(node "$scripts/release-feed.ts" leapt-over-markers "$version" "$listing" "$marker" "$outgoing_feed")"
write_markers "$markers"
if [ -n "$outgoing_upload" ]; then
  save_outgoing_feed "$outgoing_upload" "$feed"
fi
replace_feed "$feed_upload"
echo "Version $version is published."
