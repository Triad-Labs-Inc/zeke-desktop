#!/usr/bin/env bash
# Publishes a release that release-verify.sh checked, in this order:
#
# 1. uploads the DMGs and the update archives to the releases bucket, each
#    only if absent;
# 2. reads each back from the public address and compares its SHA-256, so
#    the feed never names a file the server cannot serve;
# 3. asks the public feed again and refuses unless this version is higher
#    than the one it names (a re-run of an old run after a newer release
#    must not move the feed back: only a withdrawal may);
# 4. uploads the release's copy of the feed (`Zeke-<version>-mac.yml`),
#    only if absent, and reads it back;
# 5. replaces the feed every installed app reads, and reads it back.
#
# A withdrawal puts a version's copy of the feed back, so the copy is
# uploaded only once the binaries are verified and the version is checked,
# right before the feed is replaced: a release that failed earlier leaves
# no copy to go back to. A run that fails before step 5 leaves installed
# apps offered the previous version. Once a file of its version is
# uploaded, that version can never be released again (its files stay, and
# release-check.ts refuses it), so the next try needs a new version. The
# release workflow runs it:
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

binary_uploads="$(node "$scripts/release-feed.ts" binary-uploads "$version" "$dist")"
feed_copy_upload="$(node "$scripts/release-feed.ts" feed-copy-upload "$version" "$feed")"
feed_upload="$(node "$scripts/release-feed.ts" feed-upload "$feed")"
upload_new_files "$binary_uploads"
node "$scripts/release-feed.ts" check-higher "$version"
upload_new_files "$feed_copy_upload"
replace_feed "$feed_upload"
echo "Version $version is published."
