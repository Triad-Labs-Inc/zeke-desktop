# Product analytics and error tracking (PostHog)

The server, the Mac app and the mobile app send product analytics and error
tracking to one PostHog project (US Cloud by default). The apps also send
masked session replays, only from people who ask for it.
Identity is pseudonymous: an account's opaque id and the `workspace` group's
opaque id, never an email, a name or content. Each part is off unless it is
given a project token, so local runs, tests, forks and self-hosted stacks
send nothing.

Every client sends through the server's reverse proxy, `/ingest`
(`apps/server/src/analytics/ingestProxy.ts`), never to PostHog's hosts
directly. The proxy forwards only PostHog's ingestion paths and our own
project's remote config (`/ingest/array/<our token>/config`). It forwards no
cookie and no caller's `Authorization` header, and strips `Set-Cookie`.
Without `POSTHOG_PROJECT_TOKEN` every `/ingest` path answers 404.

The proxy relays for our own project alone. Every project token in a request
must be ours, wherever PostHog reads one: the query, a JSON body or batch,
gzip (inflated piece by piece, up to 32 MiB), base64 or a form, or the
`Authorization` header the mobile SDK uses. The proxy reads a body the way
its `Content-Type` and `compression` parameter tell PostHog to, and takes only
the combinations our SDKs send, so an SDK upgrade that sends a new one needs
a change there. A request that names another project, or none, gets 403 (`apps/server/src/analytics/ingestToken.ts`).
The server's token must therefore be the one the apps are built with: a
different one there silently ends the apps' analytics.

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

## 5. Rate limits on `/ingest`

The project token is public, so the token check stops other projects, not
someone sending junk to ours. Two limits do:

1. **In the Worker**, already on in every stage with a database: 2,000
   requests a minute for one address (`INGEST_RATE_LIMIT` in
   `apps/server/src/Server.ts`), counted in each Cloudflare location, then 429. Such a request still runs the Worker.
2. **At Cloudflare's edge**, set up by hand for production: a WAF rate
   limiting rule, which stops a flood before the Worker runs or is billed. In
   the `zeke.so` zone, **Security > Security rules > Rate limiting rules**:

   | Field               | Value                                                                            |
   | ------------------- | -------------------------------------------------------------------------------- |
   | Expression          | `http.host eq "work.zeke.so" and starts_with(http.request.uri.path, "/ingest/")` |
   | Count by            | IP                                                                               |
   | Limit               | 500 requests in 10 seconds                                                       |
   | Action and duration | Block, for 10 seconds or as long as the plan allows                              |

   Keep it above the Worker's limit: an office can share one address, and a
   blocked request is lost analytics, not an error anyone sees.

The rule is not in the Alchemy Stack on purpose. `@alchemy.run/cloudflare`
can declare one (`Ruleset` with phase `http_ratelimit`), but that resource
owns the zone's whole phase, so a deploy would overwrite any other rate
limiting rule of `zeke.so`.

## 6. Privacy and masking

- **Opt-out:** desktop **Settings > General** and mobile **Account &
  Workspace > This phone** have "Send usage and crash diagnostics", on by
  default in a build with a token. Turning it off stops that device at once
  and saves the choice for the account
  (`PUT /api/me/analytics-preference`), so the server and the person's other
  devices stop too. The server asks it before every event about a person and
  sends nothing when it cannot tell. Another device hears of it when it next
  starts or signs in; until then it may still send its own events.
- **Offline:** an opt-out holds on the device from the moment it is made and
  is sent once the server can be reached, for every account signed in there
  and not only the one on screen. The server never turns a device's
  own switch back on. The rules are in
  `packages/shared/src/analyticsConsent.ts`.
- **When in doubt, off:** a device sends nothing for an account until the
  server has answered for it once, and nothing for the whole run when it
  cannot read its own stored choice (the desktop's `telemetry.json`, the
  phone's `device_meta`). Clear local cache and signing out keep the
  device's switch. A desktop build turned off never loads PostHog's code.
- **Session replay is opt-in:** a second switch beside the first, off by
  default. The answer holds on that device for the account that gave it:
  switching account or signing out turns it off. It works only with
  diagnostics on, and turning those off, on any device, turns it off too, so
  it never comes back by itself. The project settings in section 4 only allow recording: neither
  app records without that switch.
- **Identity:** pseudonymous, not anonymous: events carry the account's
  opaque id, which our own database can link to a person. The apps' copy says
  so; never call it anonymous. Neither app keeps PostHog's own state between
  launches (`persistence: "memory"`), so an identity or workspace group
  never outlives a sign-out or an account switch.
- **Replays:** desktop masks every input and all text, and leaves out
  everything marked `ph-no-capture`: messages, documents, decks, sheets,
  Studio, search, every dialog, menu, popover and tooltip, and every picture
  and PDF. Mobile masks all text and inputs, all images and sandboxed system
  views, records no touches, and shows the doc editor's WebView and every
  slide as a blank box (`PostHogMaskView`). Neither app records console logs or network calls.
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
