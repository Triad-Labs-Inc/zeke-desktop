#!/usr/bin/env bash
# Publishes a release that release-verify.sh checked: uploads the DMGs, the
# update archives and the release's copy of the feed to the releases bucket,
# each only if absent, then, last, the feed every installed app reads, and
# reads every file back from the public address. A run that fails before
# the last upload leaves installed apps offered the previous version; its
# version can never be released again (its files stay), so the next try
# needs a new version. The release workflow runs it:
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

uploads="$(node "$scripts/release-feed.ts" uploads "$version" "$dist" "$feed")"
run_uploads "$uploads"
echo "Version $version is published."
