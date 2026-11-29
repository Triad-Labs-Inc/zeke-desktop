#!/usr/bin/env bash
# Publishes a release that release-verify.sh checked, in this order:
#
# 1. lists the bucket's keys of every version's files (and withdrawal
#    markers) and refuses unless this version is higher than every version
#    that has one: a version released, withdrawn or partly uploaded keeps
#    its files for ever, and a Mac that installed it takes only a higher
#    version;
# 2. uploads the DMGs and the update archives, each only if absent;
# 3. reads each back from the public address and compares its SHA-256, so
#    the feed never names a file the server cannot serve;
# 4. reads the public feed, the one installed apps are served now, and
#    refuses unless this version is higher than the one it names (a re-run
#    of an old run after a newer release must not move the feed back: only
#    a withdrawal may);
# 5. saves those exact bytes as the outgoing version's copy of the feed
#    (`Zeke-<that version>-mac.yml`), only if absent, and reads it back; a
#    copy already there is fine when it holds the same bytes (a run that
#    stopped after saving it, or a version live again after a withdrawal,
#    saved it from this same feed), and any other copy stops the release
#    before the feed changes; with no feed published yet there is nothing
#    to save;
# 6. replaces the feed every installed app reads, and reads it back.
#
# This is the one place that says when a copy of the feed exists; the
# other scripts point here. A release never writes a copy of its own feed,
# and a withdrawal writes none. A copy of a version exists only because
# that version was the live feed when a later release replaced it (or a
# run about to replace it stopped after step 5), so a withdrawal can go
# back only to a version that really was live. A copy is not enough: a
# withdrawal also marks the version it withdraws and every version it
# skips over (release-withdraw.sh), and refuses a marked version, since
# such a version may have a copy from before or get one later. A run that
# fails before step 6 leaves installed apps offered the previous version.
# Once a file of its version is uploaded, that version can never be
# released again (its files stay, and step 1 and release-check.ts refuse
# it), so the next try needs a new version. The release workflow runs it:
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

work="$(mktemp -d)"
listing="$work/versioned-keys.json"
outgoing_feed="$work/outgoing-feed.yml"

binary_uploads="$(node "$scripts/release-feed.ts" binary-uploads "$version" "$dist")"
feed_upload="$(node "$scripts/release-feed.ts" feed-upload "$version" "$feed")"
list_keys "$(node "$scripts/release-feed.ts" versioned-prefix)" "$listing"
node "$scripts/release-feed.ts" check-above-bucket "$version" "$listing"
upload_new_files "$binary_uploads"
outgoing_upload="$(node "$scripts/release-feed.ts" outgoing-feed "$version" "$outgoing_feed")"
if [ -n "$outgoing_upload" ]; then
  save_outgoing_feed "$outgoing_upload"
fi
replace_feed "$feed_upload"
echo "Version $version is published."
