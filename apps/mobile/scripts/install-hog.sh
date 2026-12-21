#!/usr/bin/env bash
# EAS's `eas-build-post-install` hook (package.json): installs PostHog's
# `hog` CLI, which `posthog-react-native/expo`'s Xcode and Gradle steps use
# to upload Hermes source maps, only in a build given the upload
# credentials (`uploadsPostHogSourceMaps` in app.config.ts asks the same).
#
# It downloads one pinned release from GitHub and checks it against the
# SHA-256 written here before anything runs it: no package registry, no
# install script, and nothing of the build's secrets reaches either.
#
# - `$HOME/.posthog/hog` is where the Xcode step looks first
#   (`posthog-xcode.sh`'s `find_posthog_tool`).
# - `node_modules/.bin/hog`, a launcher for it, is where the Gradle step
#   looks, since EAS's PATH does not hold `$HOME/.posthog` (`posthog.gradle`'s
#   `resolveHogPath`).
#
# To move to a newer hog, take every `hog-*.tar.gz` line of the release's
# SHA256SUMS (https://github.com/PostHog/hog/releases), and check them
# against the digests GitHub shows for its assets.
set -euo pipefail

hog_version="1.3.4"

# Blank counts as unset, as in app.config.ts and metro.config.js.
is_set() {
  [ -n "$(printf '%s' "${1-}" | tr -d '[:space:]')" ]
}

if ! is_set "${EXPO_PUBLIC_POSTHOG_TOKEN-}" ||
  ! is_set "${HOG_PERSONAL_API_KEY-}" ||
  ! is_set "${HOG_PROJECT_ID-}"; then
  echo "install-hog: no PostHog upload credentials; source maps are not uploaded."
  exit 0
fi

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)
    asset="hog-darwin-arm64.tar.gz"
    sha256="5d8d6d86d5345b71a4cb1ed2ce93bcf2d65554f1aceeb18824f4fc81a842ff72"
    ;;
  Darwin-x86_64)
    asset="hog-darwin-x64.tar.gz"
    sha256="c2237f300b58ecd2f5d52a562e0004de081d8e477feb75fca50a415b310b50a7"
    ;;
  Linux-x86_64)
    asset="hog-linux-x64.tar.gz"
    sha256="3317cd6594995044719d79beb50a6dd5fa0464a0a5f0eaf20f1ed2751240c4ca"
    ;;
  Linux-aarch64 | Linux-arm64)
    asset="hog-linux-arm64.tar.gz"
    sha256="373ff05b60ccc6d57c5a4f78bfe59570366ab86aed8bc252f983f7d52ba23a4c"
    ;;
  *)
    echo "install-hog: no pinned hog for $(uname -s) $(uname -m)." >&2
    exit 1
    ;;
esac

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
  --retry 3 --output "$work/$asset" \
  "https://github.com/PostHog/hog/releases/download/v${hog_version}/${asset}"

actual="$(sha256_of "$work/$asset")"
if [ "$actual" != "$sha256" ]; then
  echo "install-hog: $asset has SHA-256 $actual, not the pinned $sha256. Not installed." >&2
  exit 1
fi

# The archive holds `hog` and the `hog-worker` it starts, side by side.
mkdir -p "$work/hog"
tar -xzf "$work/$asset" -C "$work/hog" hog hog-worker

install_dir="$HOME/.posthog"
mkdir -p "$install_dir"
install -m 0755 "$work/hog/hog" "$install_dir/hog"
install -m 0755 "$work/hog/hog-worker" "$install_dir/hog-worker"

bin_dir="$(cd "$(dirname "$0")/.." && pwd)/node_modules/.bin"
mkdir -p "$bin_dir"
printf '#!/bin/sh\nexec "%s/hog" "$@"\n' "$install_dir" >"$bin_dir/hog"
chmod 0755 "$bin_dir/hog"

echo "install-hog: hog $("$install_dir/hog" --version) installed in $install_dir."
