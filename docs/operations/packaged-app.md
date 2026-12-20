# The packaged macOS app

How to build Zeke as a Mac app, open it, and remove it again. A build on
your own Mac is signed ad hoc and not notarised. A release is signed with
our Developer ID, notarised and published by the Release workflow; see
`releases.md`. The settings are `apps/desktop/electron-builder.ts`.

An installed app always talks to production, `https://work.zeke.so`
(`installedServerAddress` in `apps/desktop/src/main/accounts/serverAddress.ts`).
Nothing outside the app can change that, `ZEKE_SERVER_URL` included. To
use another server, run the app from the repository instead (see
`two-computer-test.md`).

Production is deployed as `production-deploy.md` describes; the installed
app signs in there.

## Build on a Mac

With Node 24.11 or newer and the pnpm version in `package.json`:

```sh
pnpm install
pnpm --filter @zeke/desktop dist
```

This builds, in `apps/desktop/dist/`, one DMG per chip
(`Zeke-<version>-arm64.dmg` for Apple silicon, `Zeke-<version>-x64.dmg`
for Intel) and the update zip of each (`Zeke-<version>-arm64-mac.zip`,
`Zeke-<version>-x64-mac.zip`). Only a release build, signed with a
Developer ID, also writes the feed that names them, `latest-mac.yml`, and
the update address inside each app (`Resources/app-update.yml`); the
ad-hoc build here has neither (`publish` in `electron-builder.ts`). The apps themselves are in `dist/mac-arm64/Zeke.app` and
`dist/mac/Zeke.app`. `pnpm --filter @zeke/desktop dist:dir` builds only
the apps, which is quicker. The `.blockmap`
files beside the zips are never published. Neither script uploads
anything (`--publish never`).

To check what was built, from `apps/desktop`:

```sh
node scripts/packaged-app-check.ts dist/mac-arm64/Zeke.app dist/mac/Zeke.app
scripts/packaged-app-launch-check.sh dist/mac-arm64/Zeke.app
```

The first reads the bundle, its icon, its archive and its fuses, and checks that an
ad-hoc build has no update address (`Resources/app-update.yml`). The second starts
the app, checks that it holds its single-instance lock in its own data
folder and never creates a development run's, that macOS opens
`zeke-desktop://` links with it, and that such a link starts no second
copy, then quits it. It creates the app's data folder and Keychain item,
so do not run it on a Mac whose Zeke you use.

The Packaged app workflow in GitHub Actions does all of this on a Mac and
keeps both DMGs as an artifact for seven days. It runs only when started
by hand (Actions, Packaged app, Run workflow), because macOS runners cost
more.

## Open a local build

A build made on your own Mac opens like any app. A release, from
`https://work.zeke.so/download`, opens without any of what follows.

A build downloaded from elsewhere, such as the workflow's artifact, carries
the quarantine mark, and macOS refuses to open it the first time. Since
macOS 15, Control-click and Open no longer get past this
([Apple](https://developer.apple.com/news/?id=saqachfa)). Either:

- Open it once, then go to System Settings, Privacy & Security, scroll to
  Security, click Open Anyway for Zeke and confirm with Open
  ([Apple](https://support.apple.com/en-us/102445)); or
- after copying the app to Applications, remove the mark:

  ```sh
  xattr -dr com.apple.quarantine /Applications/Zeke.app
  ```

Only do this for a build you know came from this repository.

## The Keychain prompt

Saved sessions are encrypted with a key in the login keychain, in an item
named `Zeke Safe Storage`. When a build of Zeke uses an item another build
created, macOS asks, in words like these:

> Zeke wants to use your confidential information stored in "Zeke Safe
> Storage" in your keychain.

Enter the Mac's password and choose Always Allow. The Keychain recognises
a program by its code signature, and an ad-hoc signature is tied to that
one build ([Apple, TN3127](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements)),
so every new build asks again. Denied, Zeke cannot read the saved
sessions. A release is signed with our Developer ID, which the Keychain
recognises across builds: it asks at most once, and the answer survives
updates. Moving from an ad-hoc build to the first release asks once more.

## Where the data lives

|               | Installed app                        | Development run                               |
| ------------- | ------------------------------------ | --------------------------------------------- |
| Data folder   | `~/Library/Application Support/Zeke` | `~/Library/Application Support/@zeke/desktop` |
| Keychain item | `Zeke Safe Storage`                  | `@zeke/desktop Safe Storage`                  |
| Bundle id     | `so.zeke.desktop`                    | Electron's own                                |
| Server        | `https://work.zeke.so` only          | `http://localhost:1337` or `ZEKE_SERVER_URL`  |

The data folder holds the accounts, the remembered selections, the
local cache, and local Agentic Studio data (`studio/`, which persists across
sign-out and is only removed by explicit account removal or deleting the
folder below). The two never share anything; `installedAppName` in
`apps/desktop/src/main/appIdentity.ts` says how.

## Remove the app and its data

Quit Zeke, then:

```sh
rm -rf /Applications/Zeke.app \
  ~/Library/Application\ Support/Zeke \
  ~/Library/Caches/Zeke \
  ~/Library/Caches/so.zeke.desktop \
  ~/Library/Caches/@zekedesktop-updater \
  ~/Library/Caches/so.zeke.desktop.ShipIt \
  ~/Library/HTTPStorages/so.zeke.desktop \
  ~/Library/Preferences/so.zeke.desktop.plist \
  ~/Library/Saved\ Application\ State/so.zeke.desktop.savedState
security delete-generic-password -s "Zeke Safe Storage"
```

If Zeke was set to open at login (Settings › General), turn that off
first, or remove Zeke from Login Items in System Settings › General.

Not every one of these exists on every Mac. `@zekedesktop-updater` holds
downloaded updates and `so.zeke.desktop.ShipIt` is Squirrel.Mac's work
folder for installing one. The last line removes the Keychain item;
Keychain Access does the same.

## Change the icon

The icon's source is `apps/desktop/build/icon.svg`: the logo on Apple's
macOS grid, an 824 tile inset 100 from a 1024 canvas. To change the icon,
edit that file. `dist` and `dist:dir` first run `scripts/make-icon.ts`,
which draws it with `sips`, checks its size and alpha channel and packs it with
`iconutil` into `build/icon.icns`. That file is generated on every build
and never committed. If generating it fails, the build stops, and the
packaged app check fails for any bundle whose icon is not that file.

## Raise the version

Change `version` in `apps/desktop/package.json`, a plain `X.Y.Z`. It
becomes the bundle's version, the one About Zeke shows, and part of every
release file's name. Publishing it is `releases.md`.

## Signing

Which signature a build gets depends on its environment
(`isReleaseBuild` in `electron-builder.ts`):

- **A release**: when `CSC_LINK` (a `.p12` file or its base64) or
  `CSC_NAME` (a certificate already in the keychain) is set,
  electron-builder signs with that Developer ID Application certificate,
  with the hardened runtime, then notarises both apps with notarytool and
  staples the tickets. It then needs all three of `APPLE_API_KEY` (the
  `.p8` file's path), `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`, and
  refuses to build without them: electron-builder would otherwise skip
  notarising with only a warning. The Release workflow sets these; see
  `releases.md`.
- **Any other build** is signed ad hoc (`identity: "-"`), with no hardened
  runtime: its library validation would refuse Electron's frameworks
  under an ad-hoc signature. A Mac with Apple silicon runs no unsigned
  code, so the ad-hoc signature is the least a build needs. Such a build
  can never install an update: Squirrel.Mac accepts only an update that
  satisfies the running app's designated requirement, and an ad-hoc
  signature's requirement names that one build.

electron-builder first treats the ad-hoc `-` as text to look for in the
names of the signing certificates in the keychain, and signs ad hoc only
when none matches, so on a Mac that holds a signing certificate whose name
contains a hyphen it may sign with that certificate instead. See what a
build was signed with:

```sh
codesign -dv apps/desktop/dist/mac-arm64/Zeke.app
```

An ad-hoc signature shows `Signature=adhoc`; a certificate shows its
name as `Authority=`.

### Entitlements

Under the hardened runtime, the app and its helpers may do only what
`apps/desktop/build/entitlements.mac.plist` grants. It grants one thing:

- `com.apple.security.cs.allow-jit`: V8 compiles JavaScript at run time.
  This is the only one Electron 45 needs.
- Not `com.apple.security.cs.allow-unsigned-executable-memory`: Electron
  needs it only for a utility process started with
  `allowLoadingUnsignedLibraries`, which the runner is not.
- Not `com.apple.security.cs.disable-library-validation`, which
  electron-builder's default entitlements add: every library in the app is
  signed with the app.
- Nothing for updating: electron-updater downloads through Electron's
  network stack like the app's other requests, and Squirrel.Mac installs
  through ShipIt, a helper inside Electron's frameworks, signed with the
  app.
- Nothing for the Keychain or SQLite: the login keychain and files in the
  user's own folders need no entitlement outside the sandbox.
- Nothing for the camera, the microphone, a server or Apple Events, and no
  sandbox: the app is not for the Mac App Store.

`packaged-app-check.ts --signed` checks a release's entitlements are
exactly these. The ad-hoc build carries the same file, where it changes
nothing.

The app also sets the Electron fuses, which block starting it as plain
Node, with `NODE_OPTIONS` or with a debugger, and loading anything but an
unaltered `app.asar`; `electronFuses` in `electron-builder.ts` says why,
and `scripts/packaged-app-check.ts` checks each one in the binary.

## Updates

An installed release updates itself on macOS (`apps/desktop/src/main/updates`).
A development run and a local build never do.

- **When it checks**: about 10 seconds after start, then every hour, and
  when the person asks: **Check now** in Settings › Updates, **Check for
  updates…** in the account menu, or **Zeke** > **Check for Updates…**,
  which opens Settings › Updates, where the check shows how it goes.
- **What it downloads by itself**: a version a check finds, at once,
  while **Download updates automatically** is on (the default, remembered
  in `updates.json` at the root of the user-data folder). With it off,
  Settings says the version is available and downloads it only when the
  person clicks **Download**, after asking the feed and the withdrawal
  marker again.
- **What a check sends**: a request for
  `https://work.zeke.so/download/mac/latest-mac.yml`; when it announces a
  newer version, a `HEAD` request for that version's withdrawal marker,
  `https://work.zeke.so/download/mac/Zeke-<version>-withdrawn` (asked
  again at **Restart to update**); then the zip. All go through
  electron-updater's own Electron session (no cookie or token of the
  app's), with the fixed header
  `x-user-staging-id: 00000000-0000-0000-0000-000000000000` so no
  per-install id leaves the computer (`electronServices.ts`). No account
  data.
- **Nothing restarts by itself.** A newer version is downloaded and
  checked in the background; then **Update ready** appears at the foot of
  the sidebar with **Restart to update**, for as long as the person
  likes. Restarting first reads the downloaded archive through again,
  then asks the feed and the withdrawal marker once more, and hands it to
  Squirrel.Mac only if the archive is unchanged and the feed still
  announces that version and file; otherwise the card says why. If installing fails,
  Zeke says so and updates nothing more until it is quit and opened again;
  an update Squirrel.Mac had already staged installs as it quits.
- **What restarting loses**: text typed into a box and not sent, which
  lives only in the window (the button asks first when there is some).
  Messages sent or waiting to send are safe: the send queue is on disk.
- **Where things live**: downloads in `~/Library/Caches/@zekedesktop-updater`
  (`updaterCacheDirName` in `Resources/app-update.yml`), Squirrel.Mac's
  work in `~/Library/Caches/so.zeke.desktop.ShipIt`.

Which updates it accepts, and why, is under "Trust boundaries" in `releases.md`.
