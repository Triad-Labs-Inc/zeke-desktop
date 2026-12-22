# Releasing the Mac app

How to publish a new macOS release of Zeke, verify it, withdraw a bad release, and handle certificate or secret rotation.

Pushing tag `v<version>` on a commit of `main` triggers **Release** (`.github/workflows/release.yml`). It builds `arm64` and `x64` apps, signs them with our Developer ID certificate, notarises them with Apple, verifies the archives against the app's own update rules, and uploads them to the R2 bucket `zeke-desktop-releases`. `https://work.zeke.so/download` then serves the new DMGs and installed apps pick up the update from `https://work.zeke.so/download/mac` (`macUpdateFeedUrl` in `packages/shared/src/desktopDownloads.ts`). When `apps/mobile/` changed since the previous `v*` tag, the workflow also runs parallel `mobile` (iOS TestFlight build and auto-submit) and `mobile-android` (Android App Bundle build for Google Play Internal testing) jobs via EAS (`apps/mobile/eas.json`). Running **Release** manually via `workflow_dispatch` on `main` runs only the mobile jobs without shipping a Mac release.

The update feed address is baked into every installed app and must never change. Update verification rules live in `apps/desktop/src/main/updates/updateRules.ts` and are summarised in [05_desktop-and-cache.md](../internals/05_desktop-and-cache.md).

## Trust boundaries (operator summary)

- **Who can release:** anyone who can push a `v*` tag or run `workflow_dispatch` on `main` (a tag can point to any commit, not only `main`, and runs the workflow from that commit). The `release tags` ruleset restricts who can push `v*` tags, and the `release` GitHub environment's required reviewers gate every run.
- **What an installed app requires:** HTTPS to `work.zeke.so` (no redirects, uncompressed with `content-length`), a strictly newer `X.Y.Z` version, a 404 on the permanent withdrawal marker (`Zeke-<version>-withdrawn`), SHA-512 match, archive structure/size/`Info.plist` checks (`updateRules.ts`), and Squirrel.Mac's Developer ID team signature + downgrade check.
- **Immutability:** the R2 bucket lock prevents overwriting or deleting any `mac/Zeke-…` archive or withdrawal marker. Once any file for a version is uploaded, that version number is permanently spent. Only `latest-mac.yml` and `release-notes.json` are replaced on release.
- **If the R2 upload token leaks:** an attacker cannot ship arbitrary code (Squirrel.Mac enforces our Developer ID team signature), but they can rewrite `latest-mac.yml`, withdraw versions, or upload a sentinel high version that blocks future releases until the bucket lock is temporarily lifted in `apps/server/src/downloads/releasesBucket.ts`.

## One-time setup

Deploy `prod` first ([production-deploy.md](production-deploy.md)) so the `zeke-desktop-releases` R2 bucket exists.

Enter every secret by hand in **Settings > Environments > `release`** (never paste secrets into issues, PRs, chat, or git):

| Secret                       | Value                                                               | Source |
| ---------------------------- | ------------------------------------------------------------------- | ------ |
| `MAC_CERTIFICATE_P12_BASE64` | Developer ID Application certificate + private key (`.p12`, base64) | Step 1 |
| `MAC_CERTIFICATE_PASSWORD`   | Password chosen when exporting `.p12`                               | Step 1 |
| `APPLE_TEAM_ID`              | 10-character Apple Team ID                                          | Step 1 |
| `APPLE_API_KEY_P8`           | Full contents of the App Store Connect Team API key `.p8`           | Step 2 |
| `APPLE_API_KEY_ID`           | API key's Key ID                                                    | Step 2 |
| `APPLE_API_ISSUER_ID`        | App Store Connect Issuer ID                                         | Step 2 |
| `CLOUDFLARE_ACCOUNT_ID`      | Cloudflare Account ID                                               | Step 3 |
| `R2_ACCESS_KEY_ID`           | R2 account token Access Key ID                                      | Step 3 |
| `R2_SECRET_ACCESS_KEY`       | R2 account token Secret Access Key                                  | Step 3 |
| `EXPO_TOKEN`                 | Expo / EAS access token for iOS TestFlight & Android Play builds    | Step 4 |

Optional, for desktop diagnostics. Without `POSTHOG_PROJECT_TOKEN` the app is built with no telemetry at all; without the other two, source maps are not uploaded (and are still never shipped):

| Secret                  | Value                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `POSTHOG_PROJECT_TOKEN` | PostHog project token (`phc_…`, public by design; a `phs_`/`phx_` key fails the build) |
| `POSTHOG_CLI_TOKEN`     | PostHog personal API key with error tracking write access, for source maps             |
| `POSTHOG_PROJECT_ID`    | PostHog project ID, for source maps                                                    |

Set the repository variable `POSTHOG_CLI_HOST` only for a project outside PostHog US Cloud (default `https://us.posthog.com`).

### 1. Developer ID Application certificate

Requires the Apple Developer Program **Account Holder** (at most five certificates per team).

1. Open **Keychain Access** → **Certificate Assistant > Request a Certificate from a Certificate Authority**, save a `.certSigningRequest` to disk.
2. In [developer.apple.com/account](https://developer.apple.com/account) → **Certificates, Identifiers & Profiles > Certificates > +** → **Developer ID Application**, upload the CSR, download the `.cer`, and double-click to install it into your login keychain.
3. Note the 10-character Team ID from `Developer ID Application: <team> (<Team ID>)` → `APPLE_TEAM_ID`.
4. In Keychain Access → **My Certificates**, select the certificate → **File > Export Items** as `cert.p12` with a strong password (`openssl rand -base64 24`) → `MAC_CERTIFICATE_PASSWORD`.
5. Base64-encode into `MAC_CERTIFICATE_P12_BASE64`:
   ```sh
   base64 -i cert.p12 | pbcopy
   ```
6. Delete `cert.p12`, the `.certSigningRequest`, and `.cer` from disk, and remove the certificate/key from your login keychain once a release succeeds.

### 2. App Store Connect API key

Requires an App Store Connect **Admin** (must be a **Team** key for `notarytool`).

1. In [App Store Connect](https://appstoreconnect.apple.com) → **Users and Access > Integrations > App Store Connect API > Team Keys**, click **Generate API Key** (name `Zeke release notarisation`, access **Developer** — upgrade to **App Manager** if notarisation rejects the role).
2. Download `AuthKey_<Key ID>.p8` (shown once), record Key ID and Issuer ID (`APPLE_API_KEY_ID`, `APPLE_API_ISSUER_ID`), copy the whole file into `APPLE_API_KEY_P8` (`pbcopy < AuthKey_*.p8`), then delete the file.

### 3. R2 upload token

1. In Cloudflare Dashboard → **R2 object storage > Manage R2 API Tokens > Create Account API token**.
2. Name it `zeke-desktop-release-upload`, grant **Object Read & Write** scoped only to `zeke-desktop-releases` (Read is needed to list keys and read archived feeds during withdrawals).
3. Save `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY`.

### 4. Expo / EAS mobile credentials and token

1. Create an access token in Expo (`triad-labs-inc` organization **Access Tokens**) → `EXPO_TOKEN`.
2. Run `pnpm --filter @zeke/mobile exec eas login` and `pnpm --filter @zeke/mobile exec eas credentials --platform ios` once interactively (profile `production`) to store the Apple Distribution certificate, App Store provisioning profile for `so.zeke.mobile`, and App Store Connect API key on Expo's servers so CI can run `--auto-submit --non-interactive`.
3. For Android, store the signing keystore for `so.zeke.mobile` under Expo **Credentials → Android** and upload `google-services.json` as an Expo File environment variable named `GOOGLE_SERVICES_JSON` (`preview` and `production`). `production.android.buildType` in `apps/mobile/eas.json` produces an Android App Bundle (`.aab`) for Google Play Internal testing (`submit.production.android` targets `track: "internal"`, `releaseStatus: "draft"`), and `mobile-android` writes its download link to the GitHub job summary (add `--auto-submit` to `mobile-android` once a Google Play service account key is stored in Expo Credentials). Use the `preview` profile when you want a sideloadable `.apk`.

On `v*` tags, the `mobile` and `mobile-android` jobs check only `apps/mobile/` since the previous `v*` tag so desktop-only `packages/shared/` edits do not consume EAS builds; use manual `workflow_dispatch` on `main` when a `packages/shared/`-only change needs mobile builds or to retry a failed mobile build without re-tagging desktop.

### 5. GitHub `release` environment and tag ruleset

1. **Settings > Environments > `release`**:
   - Restrict deployment branches and tags to Tag `v*` and Branch `main` (Withdraw release and manual mobile dispatches run from `main`).
   - Add all ten secrets above.
   - Enable **Required reviewers** (and **Prevent self-review** when there are two or more reviewers) and uncheck **Allow administrators to bypass configured protection rules**.
2. **Settings > Rules > Rulesets > New tag ruleset** (`release tags`, Active):
   - Target `v*`; enable **Restrict creations**, **Restrict updates**, and **Restrict deletions**.
   - Add only the release team to the bypass list.

## Release notes

Every release requires `release-notes/<version>.md` in plain user-facing prose (headline, bullets, optional `Fixed` section; see the header of `packages/shared/src/releaseNotes.ts` for the strict format). Validate before opening the PR:

```sh
node apps/desktop/scripts/release-notes.ts check <version>
```

- The `check` job validates every file in `release-notes/` before building.
- Built apps bundle all notes up to their own version, and the release workflow publishes `release-notes.json` beside `latest-mac.yml`.
- **Spent versions:** if a previous release failed _after_ uploading files to R2, merge its notes into the next version's file and delete the spent version's notes file in the version-bump PR so it never appears in published notes.

## Cut a release

1. **Bump version & add notes** in a PR: update `version` in `apps/desktop/package.json` (plain `X.Y.Z`, higher than the live version and any spent/withdrawn version), add `release-notes/<version>.md`, run `node apps/desktop/scripts/release-notes.ts check <version>`, and merge to `main`.
2. **Deploy production first** if any Worker or DB changes landed since the last deploy ([production-deploy.md](production-deploy.md)).
3. **Tag and push `origin/main`:**
   ```sh
   git fetch origin
   git log -1 origin/main
   git tag v1.2.0 origin/main
   git push origin v1.2.0
   ```
4. **Watch the Release workflow** (**Actions > Release**). Typical runtime is 15–60 minutes depending on Apple notarisation.

### `check` job refusals

| Error message                                                     | Fix                                                                                     |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `The tag … does not match apps/desktop/package.json`              | Tag the merged commit whose `apps/desktop/package.json` has that version.               |
| `… is not a plain X.Y.Z version`                                  | Remove any prerelease/build suffix in a PR and tag again.                               |
| `The tagged commit … is not on main`                              | Tag a commit on `main`.                                                                 |
| `Version … is not higher than …` / `… already exists`             | That version is live or spent; bump to a higher version in a new PR.                    |
| `Could not reach …` / `… answered 404`                            | Check `https://work.zeke.so/health` or deploy production, then **Re-run failed jobs**.  |
| `release-notes/… is missing` / `… does not read as release notes` | Fix the notes in a PR, then move the tag (only safe when `check` failed before upload). |

To move a tag that was rejected in `check` (nothing uploaded):

```sh
git push origin :refs/tags/v1.2.0
git tag -d v1.2.0
git fetch origin
git tag v1.2.0 origin/main
git push origin v1.2.0
```

### `release` job diagnostics

- **Signing / notarisation:** failures print Apple's `notarytool log` JSON issues. To inspect any submission later on a Mac:
  ```sh
  xcrun notarytool log <submission id> --key AuthKey_<Key ID>.p8 \
    --key-id <Key ID> --issuer <Issuer ID> notary-log.json
  ```
- **Archive verification (`release-verify.sh`, `release-feed.ts archives`):** verifies Developer ID signatures, Gatekeeper, stapled tickets, entitlements, SHA-512, `Info.plist`, and architecture match before uploading.
- **Upload order (`scripts/release-upload.sh`):** writes `release-notes.json`, uploads archives and DMGs, marks any skipped intermediate versions withdrawn, archives the previous `latest-mac.yml`, and finally replaces `latest-mac.yml` and reads everything back from `https://work.zeke.so`.
- **If a failure happens _before_ any versioned archive or DMG is uploaded** (including after replacing `release-notes.json`): the version is not spent, so transient Apple/network failures can use **Re-run failed jobs** on the same tag; code fixes require a new commit.
- **If a failure happens _after_ uploading any archive or DMG:** the version is permanently spent. Bump to a higher version (and if you aborted deliberately due to a defect, immediately run **Withdraw release** with `action=mark`).

## Verify a release

1. Confirm `https://work.zeke.so/download` shows the new version and both DMGs.
2. Verify signatures and stapling on a downloaded DMG and installed app:
   ```sh
   spctl --assess --type open --context context:primary-signature -vv ~/Downloads/Zeke-<version>-arm64.dmg
   xcrun stapler validate ~/Downloads/Zeke-<version>-arm64.dmg
   spctl --assess --type execute -vv /Applications/Zeke.app
   codesign -dv --verbose=2 /Applications/Zeke.app
   ```
   Expect `accepted` / `source=Notarized Developer ID`, `The validate action worked!`, `Identifier=so.zeke.desktop`, our `TeamIdentifier`, and `flags=0x10000(runtime)`.
3. Verify Cloudflare framing (apps reject compressed or chunked update responses):
   ```sh
   curl -s -H 'accept-encoding: gzip, deflate, br, zstd' -D - -o /dev/null https://work.zeke.so/download/mac/latest-mac.yml
   curl -s -H 'accept-encoding: gzip, deflate, br, zstd' -D - -o /dev/null https://work.zeke.so/download/mac/Zeke-<version>-arm64-mac.zip
   ```
   Expect `200`, `content-length`, `cache-control: ... no-transform`, and no `content-encoding` or `transfer-encoding: chunked`.
4. On a Mac running the previous released version, trigger **Zeke > Check for Updates…**, click **Restart to update**, and confirm the new version launches with existing accounts signed in and no Keychain prompt.

## Pull a bad release back

Run **Actions > Withdraw release** from `main`:

- **`action: go-back`, `version: <earlier live version>`** — writes permanent `Zeke-<version>-withdrawn` markers for the bad version (and any skipped versions), verifies the archived feed and zips for the target version, and restores that earlier feed (`scripts/release-withdraw.sh`).
  - Apps that haven't updated yet stop being offered the bad version; `/download` offers the earlier version again.
  - Apps already on the withdrawn version stay there (downgrades are forbidden) until you ship a **higher** version.
  - If a run stops after writing markers but before restoring the feed, re-run it to finish.
- **`action: mark`, `version: <version>`** — immediately writes the permanent withdrawal marker without touching the feed. Use this when a release aborted after uploading files or must be blocked immediately before repairing the feed.

Fix forward by shipping a version **higher than the withdrawn one**.

## Certificate expiry, revocation, and leaked secrets

Installed apps validate updates by bundle ID (`so.zeke.desktop`) and Apple Team ID (`codesign -d -r- /Applications/Zeke.app`), not by a specific certificate.

- **Never change Apple teams** — doing so strands every installed app on manual reinstall.
- **Expiring certificate:** already-signed apps keep running, but new releases fail to sign. Issue a new Developer ID Application certificate on the same team (Step 1) and replace `MAC_CERTIFICATE_P12_BASE64` and `MAC_CERTIFICATE_PASSWORD` before expiry.
- **Compromised certificate:** revoking it in Apple Developer stops every already-installed app signed with it from launching, so revoke _only_ on key leak. Report compromised keys to `product-security@apple.com`, issue a new certificate, and cut a new release.

| Leaked secret                         | Action                                                                                                                                   |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `.p12` and password                   | Revoke certificate in Apple Developer, issue a new one on the same team, cut a release.                                                  |
| App Store Connect API key (`.p8`)     | Revoke in **Users and Access > Integrations > Team Keys**, generate a new one, update secrets. Installed apps are unaffected.            |
| R2 token                              | Delete in **R2 > API Tokens**, create a new scoped token, update secrets, and verify `latest-mac.yml` matches the last intended release. |
| Expo access token (`EXPO_TOKEN`)      | Revoke in Expo **Access Tokens**, audit recent EAS builds and TestFlight submissions, create a new token, and update `EXPO_TOKEN`.       |
| PostHog CLI key (`POSTHOG_CLI_TOKEN`) | Revoke the personal API key in PostHog, create a new one scoped to error tracking, and update the secret. Installed apps are unaffected. |
| GitHub admin or tag bypass rights     | Revoke access and audit the `release` environment, `release tags` ruleset, and recent **Release** runs.                                  |

To clear local updater caches on a Mac, see [packaged-app.md](packaged-app.md).
