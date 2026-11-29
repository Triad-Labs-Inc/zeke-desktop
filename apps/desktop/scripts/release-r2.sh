# What release-upload.sh and release-withdraw.sh share: writing to the
# releases bucket in Cloudflare R2 through its S3 API with the AWS CLI, and
# reading what was written back from the public address. Sourced, not run,
# by a script that has set `scripts` to this folder.
#
# Needs in the environment: CLOUDFLARE_ACCOUNT_ID, AWS_ACCESS_KEY_ID and
# AWS_SECRET_ACCESS_KEY (an R2 API token with write access to the bucket),
# and RELEASES_BUCKET. Never print them, and never run these scripts with
# `set -x`.

: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is not set}"
: "${AWS_ACCESS_KEY_ID:?AWS_ACCESS_KEY_ID is not set}"
: "${AWS_SECRET_ACCESS_KEY:?AWS_SECRET_ACCESS_KEY is not set}"
: "${RELEASES_BUCKET:?RELEASES_BUCKET is not set}"

# R2 has one region, `auto`, which the AWS CLI must be given.
export AWS_DEFAULT_REGION=auto
# The AWS CLI otherwise adds its own checksum headers to every upload, which
# R2's S3 documentation does not list for PutObject. Each upload sends the
# Content-MD5 the documentation does list, and is read back afterwards.
export AWS_REQUEST_CHECKSUM_CALCULATION=when_required
export AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
# No pager, and no profile or config file of the runner's.
export AWS_PAGER=""
export AWS_CONFIG_FILE=/dev/null
export AWS_SHARED_CREDENTIALS_FILE=/dev/null

r2_endpoint="https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com"

r2() {
  aws s3api --endpoint-url "$r2_endpoint" "$@"
}

# The SHA-256 of a file, or of standard input with no argument.
sha256_of() {
  shasum -a 256 "$@" | cut -d " " -f 1
}

# Writes one object. `new` writes only if the key is absent: R2 refuses with
# 412 when it exists, and the bucket's lock refuses to replace a versioned
# file anyway. `replace` overwrites, for the feed every installed app reads
# and the release notes.
put_object() {
  local mode="$1" key="$2" file="$3" content_type="$4"
  local md5
  md5="$(openssl dgst -md5 -binary "$file" | base64)"
  local args=(--bucket "$RELEASES_BUCKET" --key "$key" --body "$file"
    --content-type "$content_type" --content-md5 "$md5")
  case "$mode" in
    new) args+=(--if-none-match "*") ;;
    replace) ;;
    *)
      echo "::error::Unknown upload mode '$mode'."
      exit 1
      ;;
  esac
  echo "Uploading $file to $key ($mode)"
  r2 put-object "${args[@]}" >/dev/null
}

# Reads one object into a file.
get_object() {
  local key="$1" file="$2"
  r2 get-object --bucket "$RELEASES_BUCKET" --key "$key" "$file" >/dev/null
}

# Writes the keys under a prefix to a file, as a JSON array (`null` when
# there are none). The AWS CLI asks for every page of the listing by
# itself (it follows the continuation token unless given --no-paginate)
# and applies --query to all of them together.
list_keys() {
  local prefix="$1" file="$2"
  r2 list-objects-v2 --bucket "$RELEASES_BUCKET" --prefix "$prefix" \
    --query 'Contents[].Key' --output json >"$file"
}

# A folder for what the functions below fetch, deleted when the script
# ends, however it ends.
r2_temp="$(mktemp -d)"
trap 'rm -rf "$r2_temp"' EXIT

# Fetches the public address `url` with `method`, GET or HEAD, as installed
# apps' client asks for it, following no redirect. The accept-encoding is
# what the app's network stack was seen to send on its feed, marker and
# archive requests (update rehearsal, 2026-11-29); keep it equal to what the
# app sends. With `--compressed`, curl stops with an error on an encoding it
# cannot decode, and a compressed answer it can decode is refused afterwards
# by `served-response` for a file installed apps fetch. It saves the body to
# `body` (/dev/null for a HEAD) and the raw response headers, status lines
# included, to `headers`, for a `release-feed.ts` command to judge
# (`served-response`, `served-marker`, `served-status`, `withdrawal`).
#
# `--fail` makes curl exit 22 on a status of 400 or more, such as the 404
# of a marker that does not exist, and 0 on any other answer, a 200 or a
# redirect; so a 0 is never enough, and the headers are always judged
# afterwards. Under `set -euo pipefail` a failing call stops the script,
# unless it is the condition of an `if` or the left side of `||`, where
# the caller handles it (write_markers stops with its own message).
fetch_public() {
  local method="$1" url="$2" body="$3" headers="$4"
  local args
  case "$method" in
    GET) args=(--max-time 900) ;;
    HEAD) args=(--max-time 30 --head) ;;
    *)
      echo "::error::Unknown request method '$method'."
      exit 1
      ;;
  esac
  curl --fail --silent --show-error --compressed "${args[@]}" \
    -H 'accept-encoding: gzip, deflate, br, zstd' --dump-header "$headers" --output "$body" "$url"
}

# Fails unless the public address serves exactly the local file with a
# final 200 and, for the feed or an update archive, in a form every
# installed app lets through while `announcing`, a feed, is announced
# (`release-feed.ts served-response`): otherwise every installed app would
# cancel it and never update.
check_public_copy() {
  local url="$1" file="$2" announcing="$3"
  local body="$r2_temp/served" headers="$r2_temp/served.headers"
  local expected actual
  fetch_public GET "$url" "$body" "$headers"
  node "$scripts/release-feed.ts" served-response "$url" "$headers" "$announcing"
  expected="$(sha256_of "$file")"
  actual="$(sha256_of "$body")"
  rm -f "$body" "$headers"
  if [ "$actual" != "$expected" ]; then
    echo "::error::$url does not serve the uploaded $file (SHA-256 $actual, expected $expected)."
    exit 1
  fi
  echo "ok: $url serves $file"
}

# Uploads files of a version, each only if absent, from the lines
# `release-feed.ts binary-uploads` printed (key, file, content type, public
# address, tab-separated), stopping at the first failure; then reads every
# one back from the public address, an update archive as installed apps
# download it from `feed`, the feed to publish. Nothing installed apps read
# changes here: the feed is replaced afterwards, by replace_feed.
upload_new_files() {
  local uploads="$1" feed="$2"
  local key file content_type public_url
  # Read on descriptor 3, so no command in the loop can consume the list.
  while IFS=$'\t' read -r key file content_type public_url <&3; do
    put_object new "$key" "$file" "$content_type"
  done 3<<<"$uploads"
  while IFS=$'\t' read -r key file content_type public_url <&3; do
    check_public_copy "$public_url" "$file" "$feed"
  done 3<<<"$uploads"
}

# Saves the feed that is live now as its version's copy, from the one line
# `release-feed.ts outgoing-feed` printed, then reads it back from the
# public address (step 6 in the header of release-upload.sh says why a
# copy already there must hold the same bytes). `feed` is the feed to
# publish, which check_public_copy needs only for an update archive.
save_outgoing_feed() {
  local key file content_type public_url feed="$2"
  IFS=$'\t' read -r key file content_type public_url <<<"$1"
  if ! put_object new "$key" "$file" "$content_type"; then
    local existing="$r2_temp/existing-copy"
    get_object "$key" "$existing"
    if [ "$(sha256_of "$existing")" != "$(sha256_of "$file")" ]; then
      echo "::error::$key could not be written, and the bucket's copy is not the live feed, so the feed is not replaced."
      exit 1
    fi
    echo "ok: $key already holds the live feed"
  fi
  check_public_copy "$public_url" "$file" "$feed"
}

# Writes withdrawal markers (what one is: `macReleaseFiles.withdrawnMarker`
# in packages/shared/src/desktopDownloads.ts), each only if absent, from
# the lines `release-feed.ts withdrawal`, `leapt-over-markers` or `mark`
# printed; then asks the public address for each with a HEAD, as installed
# apps do, and requires the answer that tells them a marker exists
# (`release-feed.ts served-marker`, a 200). Nothing is read before the
# writes. After them, a 404 makes fetch_public fail, and any other answer
# but a 200 makes served-marker fail; either is the condition of the `if`
# below, so `set -e` does not end the script there, and it stops with its
# own message. A marker that could not be written must already be served
# (a run that stopped after writing it), whatever its bytes, or this stops
# before the feed changes.
write_markers() {
  local uploads="$1"
  local key file content_type public_url
  local headers="$r2_temp/marker.headers"
  # Read on descriptor 3, so no command in the loop can consume the list.
  while IFS=$'\t' read -r key file content_type public_url <&3; do
    [ -n "$key" ] || continue
    put_object new "$key" "$file" "$content_type" ||
      echo "$key could not be written; it must already exist"
  done 3<<<"$uploads"
  while IFS=$'\t' read -r key file content_type public_url <&3; do
    [ -n "$key" ] || continue
    if ! fetch_public HEAD "$public_url" /dev/null "$headers" ||
      ! node "$scripts/release-feed.ts" served-marker "$public_url" "$headers"; then
      echo "::error::$public_url does not serve the marker $key, so the run stops here, before any change to the feed."
      exit 1
    fi
    echo "ok: $public_url is served"
  done 3<<<"$uploads"
}

# Replaces the release notes, from the one line `release-feed.ts
# notes-upload` printed, then reads them back from the public address:
# a 200 with the same bytes. `feed` is the feed to publish, which
# check_public_copy needs only for an update archive. A server that does
# not serve the notes (one deployed before they existed answers 404)
# stops the run here.
replace_release_notes() {
  local key file content_type public_url feed="$2"
  IFS=$'\t' read -r key file content_type public_url <<<"$1"
  put_object replace "$key" "$file" "$content_type"
  check_public_copy "$public_url" "$file" "$feed"
}

# Replaces the feed every installed app reads, from the one line
# `release-feed.ts feed-upload` printed, then reads it back from the
# public address: the same bytes are the feed of the intended version,
# since `feed-upload` checked that file's version.
replace_feed() {
  local key file content_type public_url
  IFS=$'\t' read -r key file content_type public_url <<<"$1"
  put_object replace "$key" "$file" "$content_type"
  check_public_copy "$public_url" "$file" "$file"
}
