#!/usr/bin/env bash
# Withdraws the newest release by putting an earlier version's copy of the
# feed (`Zeke-<version>-mac.yml`, which release-upload.sh uploads right
# before it replaces the feed) back as the feed every installed app reads,
# then reads it back from the public address. Refuses unless the copy is
# exactly that version's feed, the version is lower than the one published
# now, and the public address serves every update archive the copy names
# with the SHA-512 and size the copy states. The Withdraw release workflow
# runs it:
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
copy="$work/copy.yml"
current="$work/current.yml"

sources="$(node "$scripts/release-feed.ts" withdrawal-sources "$version")"
IFS=$'\t' read -r copy_key feed_url <<<"$sources"
get_object "$copy_key" "$copy"
curl --fail --silent --show-error --max-time 30 --output "$current" "$feed_url"
node "$scripts/release-feed.ts" withdrawal "$version" "$copy" "$current"
feed_upload="$(node "$scripts/release-feed.ts" feed-upload "$copy")"
replace_feed "$feed_upload"
echo "The feed offers version $version again."
