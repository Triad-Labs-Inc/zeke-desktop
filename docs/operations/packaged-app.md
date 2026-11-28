# The packaged macOS app

How to build Zeke as a Mac app, open it, and remove it again. The build is
ad-hoc signed and not notarised: there is no Developer ID signature, no
auto-update and no publishing yet. The settings are
`apps/desktop/electron-builder.ts`.

An installed app always talks to production, `https://work.zeke.so`
(`installedServerAddress` in `apps/desktop/src/main/accounts/serverAddress.ts`).
Nothing outside the app can change that, `ZEKE_SERVER_URL` included. To
use another server, run the app from the repository instead (see
`two-computer-test.md`).

So the installed app can sign in only once the production server at
`https://work.zeke.so` is deployed with its database and Google sign-in,
which is separate work (issue #10 and the production server's pull
request). Until then the app opens, but the sign-in page it opens in the
browser does not load or answers 503.

## Build on a Mac

With Node 24.11 or newer and the pnpm version in `package.json`:

```sh
pnpm install
pnpm --filter @zeke/desktop dist
```

This builds one DMG per chip in `apps/desktop/dist/`:
`Zeke-<version>-arm64.dmg` for Apple silicon and `Zeke-<version>-x64.dmg`
for Intel. The apps themselves are in `dist/mac-arm64/Zeke.app` and
`dist/mac/Zeke.app`. `pnpm --filter @zeke/desktop dist:dir` builds only the
apps, which is quicker.

To check what was built, from `apps/desktop`:

```sh
node scripts/packaged-app-check.mjs dist/mac-arm64/Zeke.app dist/mac/Zeke.app
scripts/packaged-app-launch-check.sh dist/mac-arm64/Zeke.app
```

The first reads the bundle, its archive and its fuses. The second starts
the app, checks that it holds its single-instance lock in its own data
folder and never creates a development run's, that macOS opens
`zeke-desktop://` links with it, and that such a link starts no second
copy, then quits it. It creates the app's data folder and Keychain item,
so do not run it on a Mac whose Zeke you use.

The Packaged app workflow in GitHub Actions does all of this on a Mac and
keeps both DMGs as an artifact for seven days. It runs only when started
by hand (Actions, Packaged app, Run workflow), because macOS runners cost
more.

## Open an unsigned build

A build made on your own Mac opens like any app.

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
sessions. Once Zeke is signed with a Developer
ID, which stays the same from build to build, it asks at most once and the
answer survives updates.

## Where the data lives

|               | Installed app                        | Development run                               |
| ------------- | ------------------------------------ | --------------------------------------------- |
| Data folder   | `~/Library/Application Support/Zeke` | `~/Library/Application Support/@zeke/desktop` |
| Keychain item | `Zeke Safe Storage`                  | `@zeke/desktop Safe Storage`                  |
| Bundle id     | `so.zeke.desktop`                    | Electron's own                                |
| Server        | `https://work.zeke.so` only          | `http://localhost:1337` or `ZEKE_SERVER_URL`  |

The data folder holds the accounts, the remembered selections and the
local cache. The two never share anything. Electron names the folder,
the single-instance lock in it and the Keychain item after `productName`
in the `package.json` it starts from, else `name`. The packager writes
`productName: "Zeke"` into the copy inside the installed app only
(`extraMetadata` in `electron-builder.ts`); the repository's
`package.json` must never have it, or a development run would take the
installed app's name and data (`installedAppName` in
`apps/desktop/src/main/appIdentity.ts`).

## Remove the app and its data

Quit Zeke, then:

```sh
rm -rf /Applications/Zeke.app \
  ~/Library/Application\ Support/Zeke \
  ~/Library/Caches/Zeke \
  ~/Library/Caches/so.zeke.desktop \
  ~/Library/HTTPStorages/so.zeke.desktop \
  ~/Library/Preferences/so.zeke.desktop.plist \
  ~/Library/Saved\ Application\ State/so.zeke.desktop.savedState
security delete-generic-password -s "Zeke Safe Storage"
```

Not every one of these exists on every Mac. The last line removes the
Keychain item; Keychain Access does the same.

## Replace the icon

The icon is `apps/desktop/build/icon.icns`, made from
`apps/desktop/build/icon.svg`, a placeholder. To replace it, export the new
design as a 1024 by 1024 PNG, `icon-1024.png`, then on a Mac:

```sh
mkdir Zeke.iconset
for size in 16 32 128 256 512; do
  sips -z $size $size icon-1024.png --out Zeke.iconset/icon_${size}x${size}.png
  sips -z $((size * 2)) $((size * 2)) icon-1024.png --out Zeke.iconset/icon_${size}x${size}@2x.png
done
iconutil -c icns Zeke.iconset -o apps/desktop/build/icon.icns
```

Commit the new `icon.icns` and its source together.

## Raise the version

Change `version` in `apps/desktop/package.json`. It becomes the bundle's
version, the one About Zeke shows, and part of the DMGs' names.

## Signing

The build is signed ad hoc (`identity: "-"` in `electron-builder.ts`).
electron-builder first treats that `-` as text to look for in the names
of the signing certificates in the keychain, and signs ad hoc only when
none matches, so on a Mac that holds a signing certificate whose name
contains a hyphen it may sign with that certificate instead. See what a
build was signed with:

```sh
codesign -dv apps/desktop/dist/mac-arm64/Zeke.app
```

An ad-hoc signature shows `Signature=adhoc`; a certificate shows its
name as `Authority=`.

### For the Developer ID signature

Signing with a Developer ID turns on the hardened runtime
(`hardenedRuntime` in `electron-builder.ts`, now `false` because an ad-hoc
signature cannot have it). Under it, the app and its helpers take the
entitlements in `apps/desktop/build/entitlements.mac.plist`, already in
place:

- `com.apple.security.cs.allow-jit`: V8 compiles JavaScript at run time.
  This is the only one Electron 45 needs.
- Not `com.apple.security.cs.allow-unsigned-executable-memory`: Electron
  needs it only for a utility process started with
  `allowLoadingUnsignedLibraries`, which the runner is not.
- Not `com.apple.security.cs.disable-library-validation`, which
  electron-builder's default entitlements add: every library in the app is
  signed with the app.
- Nothing for the camera, the microphone, a server or Apple Events, and no
  sandbox: the app is not for the Mac App Store.

The app already sets the Electron fuses (`electronFuses` in
`electron-builder.ts`; `scripts/packaged-app-check.mjs` checks each one in
the binary). They stop anyone starting it as plain Node, with
`NODE_OPTIONS` or with a debugger on the main process, and make it load
only `app.asar`, and only while the archive matches the hash in
`Info.plist` (`ElectronAsarIntegrity`). The Keychain trusts the app's
signature, not its files, so without them whoever replaced the archive
would run their code with the app's Keychain access.
