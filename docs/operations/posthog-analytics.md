# Product analytics and error tracking (PostHog)

The server, the Mac app and the mobile app send product analytics, error
tracking and session replays to one PostHog project (US Cloud by default).
Identity is pseudonymous: an account's opaque id and the `workspace` group's
opaque id, never an email, a name or content. Each part is off unless it is
given a project token, so local runs, tests, forks and self-hosted stacks
send nothing.

Every client sends through the server's reverse proxy, `/ingest`
(`apps/server/src/analytics/ingestProxy.ts`), never to PostHog's hosts
directly. The proxy forwards only PostHog's ingestion paths and our own
project's remote config (`/ingest/array/<our token>/config`). It sends no
cookie or `Authorization` header and strips `Set-Cookie`. Without
`POSTHOG_PROJECT_TOKEN` every `/ingest` path answers 404.

## 1. Server (Infisical)

Add these in Infisical project `zeke-desktop` (`prod` for production, `dev`
only to test real sending locally):

| Name                    | Secret? | Required? | Description                                                                                                                                                                                                             |
| ----------------------- | ------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POSTHOG_PROJECT_TOKEN` | No      | Optional  | Project token (`phc_...`). Turns on server events and the `/ingest` proxy. A `phs_`/`phx_` key, or anything else not a project token, refuses to start.                                                                 |
| `POSTHOG_INGEST_HOST`   | No      | Optional  | Ingestion origin. Defaults to the one `POSTHOG_HOST` implies (`https://us.i.posthog.com`). Remote config is fetched from Cloud's regional assets host (`us-assets.i.posthog.com`), or from a self-hosted origin itself. |

## 2. Mac app (GitHub `release` environment)

Set these in **Settings > Environments > `release`** (see
[releases.md](releases.md)):

| Name                    | Kind     | Description                                                                                     |
| ----------------------- | -------- | ----------------------------------------------------------------------------------------------- |
| `POSTHOG_PROJECT_TOKEN` | Secret   | Project token, compiled in as `ZEKE_POSTHOG_TOKEN`. Without it the app has no telemetry at all. |
| `POSTHOG_CLI_TOKEN`     | Secret   | Personal API key with error tracking write access, for source map upload.                       |
| `POSTHOG_PROJECT_ID`    | Secret   | Project ID, for source map upload.                                                              |
| `POSTHOG_CLI_HOST`      | Variable | Only for a project outside US Cloud (default `https://us.posthog.com`).                         |

## 3. Mobile app (EAS environment variables)

Builds run on EAS, so these live in Expo's **Environment variables** for the
environment the `production` build profile uses, not in GitHub:

| Name                        | Visibility | Description                                                                                                            |
| --------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| `EXPO_PUBLIC_POSTHOG_TOKEN` | Plain text | Project token, written into the bundle. Without it the app sends nothing and shows no diagnostics setting.             |
| `HOG_PERSONAL_API_KEY`      | Secret     | Personal API key with error tracking write access. With the token and `HOG_PROJECT_ID`, it uploads Hermes source maps. |
| `HOG_PROJECT_ID`            | Plain text | Project ID, for source map upload.                                                                                     |
| `HOG_HOST`                  | Plain text | Only for a project outside US Cloud.                                                                                   |

With all three upload values set (blank counts as unset), `app.config.ts`
adds `posthog-react-native/expo` (an Xcode and Gradle step that uploads
source maps with PostHog's `hog` CLI), `metro.config.js` adds debug ids to
the bundle, and the `eas-build-post-install` script
(`apps/mobile/scripts/install-hog.sh`) installs `hog`. Without them none of
this runs: the upload step fails a build that has no `hog`.

`install-hog.sh` downloads one pinned `hog` release from
`github.com/PostHog/hog` and refuses it unless its SHA-256 matches the one
in the script; it never installs from npm. To move to a newer `hog`, copy
the `hog-*.tar.gz` lines of that release's `SHA256SUMS` into the script and
check them against the digests GitHub lists for the release's assets.

An installed build always sends to `https://work.zeke.so/ingest`. A
development build may set `EXPO_PUBLIC_POSTHOG_INGEST_URL` to another origin.

`@posthog/react-native-plugin` (session replay and fatal JavaScript crash
capture) needs an EAS image with Xcode 26.3 or later; its `pod install`
refuses older Xcode.

## 4. PostHog project settings

1. **Session replay:** in the project's session replay settings, turn on
   recording for web (the Mac app) and for iOS and Android. Leave console
   logs and network capture off: neither app asks for them.
2. **Error tracking:** in the project's error tracking settings, turn on
   exception autocapture. The apps' automatic capture follows that setting,
   read from remote config through the proxy.
3. **Group analytics:** add the group type `workspace`. Every client and the
   server join events to it by the workspace's id.
4. **Check the proxy** once the server has `POSTHOG_PROJECT_TOKEN`:

   ```sh
   curl -s https://work.zeke.so/ingest/array/<phc_token>/config | head -c 200   # JSON
   curl -s -o /dev/null -w '%{http_code}\n' https://work.zeke.so/ingest/static/array.js   # 404
   ```

## 5. Privacy and masking

- **Opt-out:** desktop **Settings > General** and mobile **Account &
  Workspace > This phone** have "Send anonymous usage and crash
  diagnostics", on by default in a build with a token. Turning it off stops
  events and replays at once and sends nothing more. The choice is kept in
  the desktop's `telemetry.json` and in the phone's `device_meta`, so Clear
  local cache and signing out keep it. When the app cannot read that choice
  (an unreadable file, a cache that does not open), diagnostics stay off for
  that run. A desktop build turned off never loads PostHog's code at all.
- **Identity:** neither app keeps PostHog's own state between launches
  (`persistence: "memory"`), so an identity or workspace group never
  outlives a sign-out or an account switch.
- **Replays:** desktop masks every input and all text, and leaves out
  everything marked `ph-no-capture`: messages, documents, decks, sheets,
  Studio and its dialogs, search, and every picture and PDF. Mobile masks
  all text and inputs, all images and sandboxed system views, records no
  touches, and shows the doc editor's WebView and every slide as a blank box
  (`PostHogMaskView`). Neither app records console logs or network calls.
- **Scrubbing:** every event passes `@zeke/shared/analyticsSanitize` on the
  way out: the desktop window's `before_send`
  (`apps/desktop/src/renderer/lib/analytics.ts`), the desktop main process
  (`apps/desktop/src/main/telemetry/Telemetry.ts`), the server
  (`apps/server/src/analytics/postHogAnalytics.ts`) and the mobile app's
  `before_send` (`apps/mobile/src/lib/analytics.ts`). Keys that may hold
  text are dropped. Emails, tokens, invite and shared-link codes, URL
  queries and home directory names are removed from error messages and
  stack traces. Screen names are route kinds (`/channel`, `/doc`), never
  ids, and the desktop's replay records the screen in place of the window's
  `file://` address.
- **Not sent:** mobile native crash reports (they would skip the scrubber),
  push titles and push tokens, touches, the phone's name, and IP-based
  location (the proxy forwards no address).
