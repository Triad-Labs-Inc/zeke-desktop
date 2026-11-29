#!/usr/bin/env bash
# Publishes a release that release-verify.sh checked, in this order:
#
# 1. uploads the DMGs, the update archives and the release's copy of the
#    feed to the releases bucket, each only if absent;
# 2. reads each back from the public address and compares its SHA-256, so
#    the feed never names a file the server cannot serve;
# 3. asks the public feed again and refuses unless this version is higher
#    than the one it names (a re-run of an old run after a newer release
#    must not move the feed back: only a withdrawal may);
# 4. replaces the feed every installed app reads, and reads it back.
#
# A run that fails before step 4 leaves installed apps offered the previous
# version. Once a file of its version is uploaded, that version can never
# be released again (its files stay, and release-check.ts refuses it), so
# the next try needs a new version. The release workflow runs it:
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

version_uploads="$(node "$scripts/release-feed.ts" version-uploads "$version" "$dist" "$feed")"
feed_upload="$(node "$scripts/release-feed.ts" feed-upload "$feed")"
upload_new_files "$version_uploads"
node "$scripts/release-feed.ts" check-higher "$version"
replace_feed "$feed_upload"
echo "Version $version is published."
