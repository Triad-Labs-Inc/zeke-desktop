# Releasing the Mac app

How to publish a new version of Zeke for macOS, check it, pull it back,
and set up what that needs once.

A release is one version of the app. Pushing the tag `v<version>` on a
commit of `main` starts the **Release** workflow
(`.github/workflows/release.yml`). It builds the app for both chips, signs
it with our Developer ID certificate, has Apple notarise it, checks the
result, and uploads it to the R2 bucket `zeke-desktop-releases`. Then
`https://work.zeke.so/download` offers the new DMGs, and every installed
app finds the update at `macUpdateFeedUrl`
(`packages/shared/src/desktopDownloads.ts`),
`https://work.zeke.so/download/mac`. That address is written into every
app ever installed and is the only place an app looks for updates, so it
can never change: an app that asks elsewhere never updates again and has
to be reinstalled by hand.

> **Not run anywhere yet.** No release has been published. The Developer
> ID certificate, notarisation, the Release and Withdraw release
> workflows, the upload to R2, the bucket's lock and the download routes
> on Cloudflare have run nowhere. The screens and fields named below come
> from Apple's, GitHub's and Cloudflare's documentation, fetched on
> 2026-11-29; where a page did not show a label, the step says
> "Unconfirmed". What has run: the release rules, the update rules and the
> download routes in tests with fakes, and the ad-hoc build on a macOS
> runner (`packaged-app.md`). The first real release must also show an
> installed older Zeke taking the update through Cloudflare (see "Check a
> release").
>
> One update was rehearsed on a Mac (Apple silicon, 2026-11-29) with two
> builds of this code, 0.1.0 and 0.1.1, signed with a throwaway
> self-signed certificate and pointed at a feed served from the same Mac:
> the installed 0.1.0 asked the feed, asked for the withdrawal marker,
> downloaded the archive, showed the update as ready, and at Restart asked
> the feed and the marker again, was replaced in place by 0.1.1 and
> started again, with its data folder untouched. It sent three requests
> before Restart (the feed, the withdrawal marker, the archive) and two at
> Restart (the feed and the marker again), none with account data. It did not follow a feed answered with a redirect,
> did not take an older version, and did not download a version whose
> withdrawal marker existed. A self-signed certificate cannot run under
> the hardened runtime and is a different program to the Keychain in
> every build, so the rehearsal says nothing about the hardened runtime,
> notarisation, Gatekeeper, or the Keychain staying quiet across an
> update (0.1.1 was asked for the Keychain item 0.1.0 made): the first
> real release proves the hardened runtime, notarisation and Gatekeeper,
> and the first two real releases the Keychain staying quiet, since that
> needs an update from one to the other.
>
> Expect to fix something on the first release, and read each step's
> output.

Do the first `prod` deploy (`production-deploy.md`) before anything here:
it creates the bucket, and the workflow's first check reads the public
feed at `https://work.zeke.so`.

## Who can publish, and what the app trusts

Every installed copy of Zeke runs whatever a release uploads, so it
matters who can start one and what an app accepts.

**Who can publish: whoever may create a `v*` tag.** A tag push runs the
workflow file as it is at the tagged commit, with every secret of the
GitHub `release` environment. Someone who can push a `v*` tag on any
commit could therefore run an edited copy of the workflow with the
signing certificate and the bucket's write key. The workflow's own check
that the commit is on `main` runs inside that same file: it stops honest
mistakes, not a person with tag rights. What limits it is outside the
repository:

- the `release` environment accepts only tags `v*` and the branch `main`
  (setup step 4), so no other branch or tag reaches its secrets;
- a tag ruleset lets only the people who release create, move or delete
  `v*` tags (setup step 5);
- once the repository is public, required reviewers on the environment
  make a person approve each run (setup step 6).

Anyone with admin rights on the repository can change the environment and
the ruleset, so admin rights amount to release rights.

**What an installed app trusts.** The numbered rules are the ones at the
top of `apps/desktop/src/main/updates/updateRules.ts`, with the same
numbers and the function that holds each; the others are named for what
they are. In the order an update meets them:

- **The fixed feed address** built into the signed app, over HTTPS to
  `work.zeke.so`. Nothing at run time can change it. The feed is at most
  64 KiB (`macFeedMaxBytes` in `packages/shared/src/desktopDownloads.ts`):
  the server answers 503 for a larger one.
- **Rule 1** (`isNewerVersion`): only a version strictly newer than the
  one running, written plain `X.Y.Z`. An app never installs an older
  version.
- **Rule 2** (`isFeedRequest`, `responseLimit`): only the announced
  version's update archives, by their catalogue names, under the feed
  address. electron-updater's session cancels every request but the
  feed's, an update archive's and a withdrawal marker's there, a
  redirect's included. Every file must state its size, at most 1 GiB
  (`macUpdateArchiveMaxBytes`; the release job refuses a larger archive);
  every response must declare, uncompressed, a length within the
  catalogue's ceiling for its kind (the feed, a marker) or, only during a
  download, the archive's announced size, and the download stops if more
  arrives.
- **Rule 6** (`withdrawalOf`): only a version the server says was never
  withdrawn. After the feed announces a version and before any download,
  and again at **Restart to update** after the file is read through
  (rule 5) and right before the hand-over, the app asks for its
  withdrawal marker and goes on only on a 404. A 200
  counts as the feed announcing nothing newer (an update in hand is
  deleted); any other answer, or none, counts as a failed check (an
  update in hand stays, uninstalled).
- **electron-updater's SHA-512 check:** after the download, the archive's
  SHA-512 must be the one the feed names.
- **Rule 3** (`isAnnouncedArchive`): an archive of the size the feed
  announces for it, declaring at most `maxArchiveEntries` entries and
  `maxExpandedSize` bytes once extracted, holding exactly `Zeke.app`,
  with no two entries that
  would land on the same file of a case-insensitive disk, whose
  `Info.plist` names the announced version and our bundle id,
  `so.zeke.desktop`, and whose main executable is built for a chip the Mac
  can start (electron-updater picks the archive by its name alone). An
  entry name containing `^`, `?` or a backslash is refused (macOS
  `unzip` prints a control character as `^` and a letter, and DEL or a C1
  control as `?`). Before uploading, the release job runs rules 1, 3 and
  5 and rule 2's checks of the feed's files with the app's own code on
  each built archive against the feed it publishes
  (`release-feed.ts archives`), so it never publishes an archive
  installed apps refuse. How the files arrive (rule 2's `responseLimit`)
  is not checked by the app's code: the read-back after upload checks it
  (`release-served.ts`) before the feed moves.
- **At Restart to update**, in this order: rule 5 first, then rule 4 and
  rule 6 asked last, immediately before the hand-over to Squirrel.Mac.
  A withdrawal that lands after the marker was answered and before
  Squirrel.Mac installs, a moment, is not seen by that install.
- **Rule 4** (`isSameArchive`): at **Restart to update**, after rule 5,
  the feed must still announce that archive: the same version, and the
  downloaded file with the same SHA-512 and size.
- **Rule 5** (`isArchiveToHandOver`): first at **Restart to update**,
  the app reads the downloaded file through again: its SHA-512
  must still be the announced one and rule 3 must still hold, or the app
  deletes it and asks the feed again before any download; if it cannot delete it, updating
  stops until Zeke is quit and opened again. An app attempts one install
  per run:
  after a failed one it updates nothing more until it is opened again,
  and an update Squirrel.Mac had already staged then installs as it
  quits.
- **Squirrel.Mac's own check**, last: Squirrel.Mac, which installs the
  update, accepts the new app only if its signature satisfies the running
  app's designated requirement: signed by a Developer ID of the same
  team, with the same bundle id; and, with
  `ElectronSquirrelPreventDowngrades` in its `Info.plist`, only if the
  app it extracted is not a lower version than the running one.

**Someone who can write to the bucket** (a leaked R2 upload token, or
anyone who administers the Cloudflare account) can replace the feed,
since every release replaces it with that same token. They cannot:

- run their own code on people's Macs through an update: an unsigned app,
  or one signed by another team, fails Squirrel.Mac's signature check;
- serve an older genuine Zeke as a new version: rule 3 reads the real
  version inside the archive, and Squirrel.Mac's downgrade refusal reads
  it again in the app it extracted;
- replace a published file: the bucket's lock refuses to overwrite or
  delete any `mac/Zeke-…` file, and each upload is written only if the
  name is free;
- get a withdrawn version installed: the app refuses a version whose
  withdrawal marker (rule 6), `https://work.zeke.so/download/mac/Zeke-<version>-withdrawn`,
  exists (`macReleaseFiles.withdrawnMarker` in
  `packages/shared/src/desktopDownloads.ts` explains it);
- remove a marker: markers are under the same lock.

They can:

- hide a release, or every update, by replacing or deleting the feed;
- mark versions withdrawn, which only blocks them;
- block every future release, until a deploy changes the bucket's lock:
  upload a file under a catalogue name with a version as high as the
  catalogue accepts (nine digits a part, such as `999999999.0.0`), and the
  release job refuses every lower version. The recovery needs whoever
  deploys the Stack: narrow or remove the lock in
  `apps/server/src/downloads/releasesBucket.ts` and deploy, delete the
  key with a Cloudflare admin's R2 access, then restore the lock and
  deploy again;
- announce a genuine build whose release run stopped before replacing the
  feed, to the Macs below it. Answer it by marking that version at once
  (the Withdraw release workflow's `mark`, which never reads the feed, so
  it works on the version the feed names too): installed apps ask for the
  marker before every download and at Restart, so they refuse it from
  then on; then repair the feed with `go-back` or a new release. Without
  a mark, a later release marks it only while a feed is live (a release
  marks every such version between the live one and its own); with no
  feed published a release marks nothing. That build passed every
  signature and notarisation check of the release job, and announcing it
  is what the job was about to do;
- change what a **new** person downloads from the page, which offers the
  DMGs of the version the feed names unless that version has a marker:
  point it at a genuine older
  version, or add a DMG under a new name with a feed of their own. What
  protects that person is Gatekeeper and notarisation: a DMG that is not
  signed and notarised is refused with a warning, but one signed and
  notarised by another developer would still open. That is why access to
  the bucket and the Cloudflare account must stay tight.

Someone with Cloudflare admin rights can also remove the lock rule, and
with it every guarantee above that rests on the lock.

Considered and not taken: putting the feed in a second bucket with its
own token. It would separate nothing today, since the same release job
needs both credentials and an R2 token cannot be limited to a key prefix.
Signing the feed, with a key installed apps check, is the next step if
this threat grows.

**Someone who controls the network** can only block updates: the app
talks HTTPS to a fixed host and checks everything above.

**A program already running as you on this Mac** is outside what the
updater can defend: it can already replace `/Applications/Zeke.app`, read
Zeke's local files and do anything else you can. Through an update it can
do less. It could replace the downloaded archive, which waits in a cache
folder you can write to. Rule 5 refuses a file whose bytes changed before
its last read, but electron-updater opens the file again by its path
after rules 4 and 6 are answered, when Squirrel.Mac asks for it, and Squirrel.Mac checks no
digest. A file swapped in that moment still has to pass Squirrel.Mac's
check, so it can only install another genuine Zeke signed by us, not
lower than the running version (a withdrawn release, say), never other
code.

**A stolen signing certificate** lets the thief sign apps as us, and an
app they sign would pass Squirrel.Mac's signature check. Revoke it (see
the last section).

**A compromised dependency in the release build** runs with the signing
certificate and the API key in its environment during the packaging step.
What limits it: the lockfile is frozen (`pnpm install --frozen-lockfile`),
install scripts run only for the packages `allowBuilds` in
`pnpm-workspace.yaml` allows, and each secret reaches only the one step
that needs it.

## One-time setup

You need: the Apple Developer Program **Account Holder** for step 1, an
App Store Connect **Admin** for step 2, a Cloudflare account admin for
step 3, and a repository admin for steps 4 to 6. Work on your own Mac.

Every value below goes into one secret of the GitHub `release`
environment, named in the step. **Enter each secret by hand in GitHub's
web page. Never paste one into a chat, an issue, a pull request or a file
in the repository.**

| Secret                       | What it is                                                          | Step |
| ---------------------------- | ------------------------------------------------------------------- | ---- |
| `MAC_CERTIFICATE_P12_BASE64` | The Developer ID Application certificate and key, `.p12`, in base64 | 1    |
| `MAC_CERTIFICATE_PASSWORD`   | The `.p12` file's password                                          | 1    |
| `APPLE_TEAM_ID`              | The Apple team's Team ID                                            | 1    |
| `APPLE_API_KEY_P8`           | The App Store Connect API key's `.p8` file, whole                   | 2    |
| `APPLE_API_KEY_ID`           | The API key's Key ID                                                | 2    |
| `APPLE_API_ISSUER_ID`        | The API keys' Issuer ID                                             | 2    |
| `CLOUDFLARE_ACCOUNT_ID`      | The Cloudflare account ID                                           | 3    |
| `R2_ACCESS_KEY_ID`           | The R2 token's Access Key ID                                        | 3    |
| `R2_SECRET_ACCESS_KEY`       | The R2 token's Secret Access Key                                    | 3    |

Steps 1 to 3 produce the values; step 4 stores them. Do step 4 first
and add each secret as you get it, so no value waits anywhere else.

### 1. The Developer ID Application certificate

Only the Account Holder can create a Developer ID certificate, and a team
can have at most five Developer ID Application certificates
([Apple](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/)).

1. **Create a certificate signing request**
   ([Apple](https://developer.apple.com/help/account/certificates/create-a-certificate-signing-request/)).
   Open **Keychain Access** (in `/Applications/Utilities`), choose
   **Keychain Access > Certificate Assistant > Request a Certificate from
   a Certificate Authority**. Fill **User Email Address** and **Common
   Name** (such as `Zeke release`), leave **CA Email Address** empty,
   choose **Saved to disk**, click **Continue** and save the
   `.certSigningRequest` file. This also creates the private key in your
   login keychain.
2. At [developer.apple.com/account](https://developer.apple.com/account),
   open **Certificates, Identifiers & Profiles**, click **Certificates** in
   the sidebar, then the add button (**+**). Under **Software**, select
   **Developer ID**, click **Continue**, and choose **Developer ID
   Application**. **Choose File**, select the request file, **Continue**,
   then **Download**.
3. Double-click the downloaded `.cer` file. It appears in Keychain Access
   under **My Certificates**, named `Developer ID Application: <team name>
(<Team ID>)`, with the private key under it.
4. **The Team ID** is the ten characters in parentheses in that name
   ([Apple](https://developer.apple.com/help/account/certificates/certificates-overview/)).
   It is also shown at [developer.apple.com/account](https://developer.apple.com/account)
   under **Membership details** (Unconfirmed: Apple's help page did not
   show that label). It goes in **`APPLE_TEAM_ID`**. The release checks
   that every signature belongs to this team.
5. **Export the certificate with its key.** In **My Certificates**, select
   the certificate (not the key alone), choose **File > Export Items**,
   pick the file format **Personal Information Exchange (.p12)**
   (Unconfirmed: Apple's page names the **File Format** menu but not this
   item), save it as `cert.p12`, and set a password when asked
   ([Apple](https://support.apple.com/guide/keychain-access/import-and-export-keychain-items-kyca35961/mac)).
   Make the password with `openssl rand -base64 24`. It goes in
   **`MAC_CERTIFICATE_PASSWORD`**.
6. Copy the file's base64 to the clipboard and paste it into
   **`MAC_CERTIFICATE_P12_BASE64`** (step 4):

   ```sh
   base64 -i cert.p12 | pbcopy
   ```

7. Once GitHub has the secret, delete `cert.p12`, the
   `.certSigningRequest` file and the downloaded `.cer` file:

   ```sh
   rm cert.p12
   ```

   The certificate and its private key stay in your login keychain;
   whoever can use your Mac's login can sign as us. Once the secret works
   (after the first release), delete them there too (Keychain Access,
   select the certificate, **Delete**). If the secret is ever lost, make a
   new certificate the same way; a new certificate of the same team keeps
   updates working (see the last section).

### 2. The App Store Connect API key

notarytool signs in with a **Team** key: an individual key cannot use
notarytool, and only an Admin can generate team keys
([Apple](https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api)).
If the **Integrations** tab offers **Request Access**, the Account Holder
must request API access first and wait for Apple to grant it.

1. In [App Store Connect](https://appstoreconnect.apple.com), select
   **Users and Access**, then the **Integrations** tab, then **App Store
   Connect API** in the left column, and make sure **Team Keys** is
   selected.
2. Click **Generate API Key** (or the add button, **+**). **Name**:
   `Zeke release notarisation`. Under **Access**, choose **Developer**.
   Unconfirmed: Apple's pages do not say which role notarytool needs at
   the least; Developer is the lowest role commonly used for it. If
   notarisation fails with an authorisation error, make a new key with
   **App Manager**. Click **Generate**.
3. Click **Download API Key** next to the new key. The `AuthKey_<Key ID>.p8`
   file can be downloaded **once**; Apple keeps no copy.
4. Note the **Key ID** (in the key's row) and the **Issuer ID** (shown
   above the list of keys; Unconfirmed: Apple's page does not say where).
   They go in **`APPLE_API_KEY_ID`** and **`APPLE_API_ISSUER_ID`**.
5. Copy the whole `.p8` file, including its `BEGIN` and `END` lines, into
   **`APPLE_API_KEY_P8`**:

   ```sh
   pbcopy < AuthKey_*.p8
   ```

   Then delete the file. A lost key is replaced by revoking it and
   generating a new one.

### 3. The R2 upload token

Only **after the first `prod` deploy** (`production-deploy.md`), which
creates the bucket `zeke-desktop-releases`: a token can only be scoped to
a bucket that exists.

1. **The account ID.** In the Cloudflare dashboard, **Workers & Pages**,
   the **Account Details** section, the copy button next to **Account ID**
   ([Cloudflare](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/)).
   It goes in **`CLOUDFLARE_ACCOUNT_ID`**.
2. Go to **R2 object storage**. Under **Account Details**, select
   **Manage** next to **API Tokens**, then **Create Account API token**
   ([Cloudflare](https://developers.cloudflare.com/r2/api/tokens/)). An
   account token keeps working if the person who made it leaves the
   account.
3. Name it `zeke-desktop-release-upload`. **Permissions**: **Object Read &
   Write**. Scope it to the bucket `zeke-desktop-releases` only
   (Unconfirmed: Cloudflare's page says such a token can be scoped to a
   set of buckets but does not name the control). Read is needed too: a
   withdrawal reads an earlier version's feed from the bucket, and a
   release and a withdrawal list the bucket's keys.
4. **Create Account API token**. Copy the **Access Key ID** into
   **`R2_ACCESS_KEY_ID`** and the **Secret Access Key** into
   **`R2_SECRET_ACCESS_KEY`**. The secret is shown once.

### 4. The GitHub `release` environment

The repository's **Settings** > **Environments** > **New environment**,
name `release`, **Configure environment**
([GitHub](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)):

1. **Deployment branches and tags**: choose **Selected branches and
   tags**. **Add deployment branch or tag rule**, **Ref type** **Tag**,
   pattern `v*`, **Add rule**. Again with **Ref type** **Branch**, pattern
   `main`, **Add rule**: the Withdraw release workflow runs from `main`.
2. **Environment secrets**: for each of the nine secrets in the table
   above, **Add Secret**, the name exactly as written, the value, **Add
   secret**.

Leave **Required reviewers** empty while the repository is private: on
GitHub's Free, Pro and Team plans they work only for public repositories.

### 5. The tag ruleset

**Settings** > **Rules** > **Rulesets** > **New ruleset** > **New tag
ruleset**
([GitHub](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository)):

1. **Ruleset name**: `release tags`. **Enforcement status**: **Active**.
2. **Bypass list**: **Add bypass**. GitHub lets roles, teams and apps
   bypass, not single people. Add a team of the organisation that holds
   only the people who may release (create one first if needed), with
   **Add Selected**. Do not add a role that people who do not release
   also hold.
3. **Target tags**: **Add a target**, include by pattern `v*`
   (Unconfirmed: the exact name of the include option).
4. **Tag protections**: select **Restrict creations**, **Restrict
   updates** and **Restrict deletions**
   ([GitHub](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)).
5. **Create**.

### 6. When the repository becomes public

Back in **Settings** > **Environments** > `release`: select **Required
reviewers**, add the people who may approve a release (up to six), select
**Prevent self-review** if there are two or more, and **Save protection
rules**. Deselect **Allow administrators to bypass configured protection
rules**. Every release and withdrawal then waits for one approval before
it gets a secret.

## Release notes

Every release has notes, `release-notes/<version>.md` at the repository
root, written for people who use Zeke: plain words, no pull request
numbers. The format is tiny and read strictly (a headline, bullets, an
optional "Fixed" list, plain text only); the one description of it is
the header of `packages/shared/src/releaseNotes.ts`. Check a file with:

```sh
node apps/desktop/scripts/release-notes.ts check <version>
```

- **A release fails early without them.** The Release workflow's
  `check` job runs that same check for the tagged version, before
  anything is built, and refuses any file of `release-notes/` that does
  not read or is not named `<version>.md`.
- **The app bundles them.** Each build carries every notes file up to its
  own version, so Settings › Updates › Release notes and the "Updated to
  Zeke …" card after a restart need no network.
- **Each release publishes them** as `release-notes.json` beside the feed
  (`https://work.zeke.so/download/mac/release-notes.json`): every
  version's notes up to the one released, newest first, each with the day
  of its tag's commit (`release-notes.ts build`). Like the feed, each
  release replaces it, and the bucket's lock does not keep it. An
  installed app that updates itself fetches it to show the notes of the
  version it found; the download page shows that version's headline, and
  `https://work.zeke.so/download/release-notes` lists every release.
  Every reader hides the versions above the one it knows is real: the
  server, those above the feed's version; the app, those above the one
  it runs or the one the updater announces. That hides the notes a run
  that stopped halfway uploaded for its own version. No reader can tell
  a lower version that never went live, so keep such notes out of the
  folder (next point). A withdrawal does not touch the file: a version
  withdrawn after going live keeps its notes, as it was released.
- **A version spent without going live** (its run failed after uploading
  its files, see "When a version is spent"): before tagging the next
  version, move what its notes say into the next version's file and
  delete the spent version's file, in the same pull request that raises
  the version. Otherwise `build` publishes every file at or below the
  version released, and the spent version would show as released in the
  published notes, on the server's page and in the notes bundled with
  later apps.
- **Upload order.** The upload step replaces `release-notes.json` and
  reads it back right after the bucket check, before any file of the
  version is uploaded and long before the feed moves (step 2 in the
  header of `apps/desktop/scripts/release-upload.sh`), so the feed never
  names a version whose notes are not served.
- **Deploy production before the first release that relies on them.** A
  Worker deployed before this change does not know the name
  `release-notes.json` and answers 404 for it, so the upload step's
  read-back fails: the run stops in step 2, after writing the file to the
  bucket but before uploading any file of the version, so the version is
  not spent and installed apps notice nothing. Deploy production
  (`production-deploy.md`), then **Re-run failed jobs**. The order is:
  deploy production, then push the tag (step 2 of "Cut a release").
- **The feed does not change.** No field was added to `latest-mac.yml`,
  so installed 0.1.2 copies keep updating exactly as before; they simply
  show no notes.

## Cut a release

1. **Raise the version and write its notes** in a pull request: `version` in
   `apps/desktop/package.json`, a plain `X.Y.Z` with no suffix, higher
   than the published one (`https://work.zeke.so/download` shows it) and
   than any version withdrawn before, and `release-notes/<version>.md`
   (see "Release notes"; if the previous version was spent without going
   live, move its notes in, as said there).
   Merge it as any pull request.
2. **Deploy production first when the Worker changed.** If the merged
   commits since the last deploy change the Worker (always before the
   first release with release notes), run **Deploy production**
   (`production-deploy.md`) and wait for it to finish.
3. **Tag the merged commit and push the tag**, from a person in the
   ruleset's bypass team:

   ```sh
   git fetch origin
   git log -1 origin/main     # check it is the merged version change
   git tag v1.2.0 origin/main
   git push origin v1.2.0
   ```

4. **Watch the run**: **Actions** > **Release** > the run for the tag.
   It takes from tens of minutes to two hours, most of it waiting for
   Apple.

**The `check` job** runs on Linux with no secret. Each refusal is a
sentence in the job's log. It sees only the public address, so the
`release` job lists the bucket itself before uploading anything and
refuses a version that is not higher than every version with a file there
(the last row):

| It says                                                                | Fix                                                                                                             |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| The tag … does not match apps/desktop/package.json                     | You tagged the wrong commit, or the version is not merged. Tag the commit whose `package.json` has the version. |
| … is not a plain X.Y.Z version                                         | Remove the suffix in a new pull request and tag again with the new version.                                     |
| The tagged commit … is not on main                                     | Tag a commit of `main`.                                                                                         |
| Version … is not higher than …, the version the public feed names      | Raise the version in a new pull request.                                                                        |
| … already exists: version … was published or partly published before   | That version is spent. Raise the version.                                                                       |
| Version … is not higher than …, which has files in the releases bucket | The `release` job's upload step, before it uploads anything. Raise the version above the one it names.          |
| Could not reach … / … answered …                                       | `work.zeke.so` did not answer as expected. Check `https://work.zeke.so/health`, then **Re-run failed jobs**.    |
| … answered 404: production's download routes are not deployed          | Deploy production (`production-deploy.md`), then **Re-run failed jobs**.                                        |
| release-notes/… is missing / … does not read as release notes          | Fix the notes in a pull request (the sentence names the file and line), then move the tag (below).              |

A tag that was refused can stay; delete it only if it would confuse
someone. To release the same version from a later commit (the notes
fixed, say), move the tag: since the `check` job refused it, nothing of
the version was uploaded. Someone in the bypass team deletes it and tags
the merged commit again (step 3):

```sh
git push origin :refs/tags/v1.2.0
git tag -d v1.2.0
git fetch origin
git tag v1.2.0 origin/main
git push origin v1.2.0
```

**Re-run failed jobs** runs the failed job again with the jobs after it;
it is what every row and step here means by running again.

**The `release` job** runs on a macOS runner with the environment's
secrets. Its steps, and what a failure in each means:

- **Build, sign and notarise the apps.** electron-builder signs both apps
  with the certificate, then submits each to Apple and staples the
  ticket. A signing error names the certificate: a wrong password, a
  `.p12` without its private key, or an expired or revoked certificate.
  "A signed build must be notarised, but … are not set" means an API key
  secret is missing. A notarisation failure prints Apple's verdict and
  the log ("Diagnostics from notarytool log"): a JSON list of `issues`,
  each with the file's `path` and a `message`; fix what it names in a
  pull request.
- **Check every signature, and notarise the DMGs**
  (`scripts/release-verify.sh`). It refuses an app or DMG whose signature
  does not verify, is not of the team in `APPLE_TEAM_ID`, is not accepted
  by Gatekeeper as notarised Developer ID, or has no stapled ticket, and
  an app that fails `packaged-app-check.ts --signed` (hardened runtime, entitlements,
  contents). For a DMG Apple rejects, it prints the notarytool log too.
  To read a submission's log later, on a Mac with any team API key:

  ```sh
  xcrun notarytool log <submission id> --key AuthKey_<Key ID>.p8 \
    --key-id <Key ID> --issuer <Issuer ID> notary-log.json
  ```

- **Start the arm64 app and send it a link.** The signed app did not
  start or did not take a link; see `packaged-app.md`.
- **Write the feed to publish.** The zips on disk are not what
  electron-builder's feed describes, or it lists an unexpected file.
- **Judge the update archives as installed apps will**
  (`release-feed.ts archives`). The installed app's own rules
  (`src/main/updates/updateRules.ts`) refuse the feed or an archive on
  its chip: its SHA-512 or size, too many entries or expanded bytes, an
  entry outside the app or two that collide on a case-insensitive disk,
  an `Info.plist` with another version or bundle id, or an executable for
  the other chip. Fix the build in a pull request.
- **Write the release notes to publish** (`release-notes.ts build`).
  The tags are fetched with the history, for each version's day; a
  version whose tag is missing gets no day.
- **Upload, then replace the feed installed apps read.** Replaces the
  release notes (a 404 there means production is not deployed with them,
  see "Release notes"), uploads the files and replaces `latest-mac.yml`
  in the order the header of `scripts/release-upload.sh` gives, reading
  each back from `https://work.zeke.so`. Before it replaces the feed, it writes a
  withdrawal marker for every version between the live one and this one
  (the versions whose release stopped halfway, which never went live;
  with no feed published it marks none, since a missing feed may be a
  pause and every such version is below this one), then saves the feed
  being replaced as that version's copy, the one a withdrawal can put
  back; a live feed it cannot read stops the release there. A failure before the feed is replaced leaves installed apps and
  the page on the previous version.

**When a version is spent.** Once any file of a version is in the bucket,
its names can never be used again: the lock keeps the file, and the
`check` job and the upload step refuse the version. Raise the version and
tag again; while a feed is live, that release marks the spent version
withdrawn, so no installed app ever takes it. If you stopped a release on
purpose after its files were uploaded (you found a defect, say), do not
wait for the next release: mark that version so no app can ever be
offered it (**Withdraw release** with **action** `mark`, see "Pull a bad
release back"). Before the upload step nothing is in the bucket: a
failure that was only passing (Apple slow, a network error) can be retried with **Re-run failed jobs**
on the same run; a failure that needs a code change needs a new commit,
so a new version.

**Cost.** GitHub bills macOS runners per minute at about ten times a
Linux runner on a private repository ($0.062 against $0.006 a minute,
[GitHub](https://docs.github.com/en/billing/concepts/product-billing/github-actions)),
from the plan's included usage first. The job's two-hour limit caps a run
at about $7.50. That is why nothing but a tag starts it. Public
repositories pay nothing for standard runners.

## Check a release

1. Open `https://work.zeke.so/download`. It names the new version and
   offers a DMG per chip.
2. On a Mac that has never run Zeke (or after removing it, see
   `packaged-app.md`), download the DMG for its chip, open it, drag Zeke to
   Applications and open it. There must be no warning beyond macOS's
   usual "downloaded from the internet" question.
3. Check by hand, with the version you released:

   ```sh
   spctl --assess --type open --context context:primary-signature -vv ~/Downloads/Zeke-1.2.0-arm64.dmg
   xcrun stapler validate ~/Downloads/Zeke-1.2.0-arm64.dmg
   spctl --assess --type execute -vv /Applications/Zeke.app
   codesign -dv --verbose=2 /Applications/Zeke.app
   ```

   Expect: both `spctl` lines print `accepted` and
   `source=Notarized Developer ID`; `stapler` prints
   `The validate action worked!`; `codesign` prints
   `Identifier=so.zeke.desktop`, `Authority=Developer ID Application: …`,
   our `TeamIdentifier`, and `flags=0x10000(runtime)`.

4. **Update an older copy.** On a Mac with an older **released** Zeke
   (a local build cannot update, see `packaged-app.md`), signed in: **Zeke**
   menu > **Check for Updates…**. Settings opens at **Updates**, which
   shows the check, then the download with its progress, and once
   downloaded, **Zeke X is ready** (and **Update ready** at the foot of the
   sidebar). Click **Restart to update** (if a text box holds unsent text,
   confirm with **Restart**). Zeke quits and opens again. **Zeke** > **About
   Zeke** shows the new version, the accounts are still signed in, and no
   Keychain prompt appeared.

The first release cannot be checked this way: it needs an earlier release
installed. Check it with the second.

5. **Cloudflare's answers.** The installed app cancels a feed, marker or
   archive response that arrives compressed or without a declared length,
   so an app would never update if Cloudflare compressed the feed. The
   download routes forbid it with `no-transform`, and only production
   shows what Cloudflare actually sends. The release job refuses an
   archive (before the feed moves) or a feed (after) that installed apps
   would cancel, judged by their own rule; look for yourself with a
   `GET` (a `HEAD` cannot show a `GET`'s framing), printing the headers
   and discarding the body, for the feed and one update archive. Name the
   encodings yourself: curl asks only for those its own build supports,
   and the app asks for these four, so without the header you could see
   an uncompressed answer where the app would get a compressed one:

   ```sh
   curl -s -H 'accept-encoding: gzip, deflate, br, zstd' -D - -o /dev/null https://work.zeke.so/download/mac/latest-mac.yml
   curl -s -H 'accept-encoding: gzip, deflate, br, zstd' -D - -o /dev/null https://work.zeke.so/download/mac/Zeke-<version>-arm64-mac.zip
   ```

   Each must show status 200 (not a redirect), `content-length`, no
   `content-encoding`, no `transfer-encoding: chunked`, and `cache-control` with
   `no-transform`. Until an installed older Zeke
   has taken an update through Cloudflare (step 4, with the second
   release), this is unproven.

6. **Reactions with VoiceOver.** Tab to a reaction pill with VoiceOver
   on: it may be read before its who-reacted description exists (the
   description renders after the tooltip opens, on keyboard focus).
   Check that VoiceOver reads who reacted.

7. **Notifications.** Only a signed build shows them on macOS. With two
   accounts in two places (another Mac, say), have the other react to a
   message of yours, then a second person (or a second emoji from someone
   new) within the minute: one banner with a sound, then the same
   notification's words change in place ("… and 1 other reacted …") with
   no second banner and no sound, and one entry in Notification Center.
   Click it: Zeke comes forward on the message. The same person taking
   the reaction back and adding it again shows nothing more. Until seen
   once, the replacement by id (`electronServices.ts`) is unproven.

8. **Files in the message box.** Signed in, in a channel:
   - Click the box's **+**: the system's file chooser opens. Choose a
     photo and a PDF: both appear in the tray at once, upload with their
     bar along the tile's bottom edge, and the photo's tile shows its
     small preview, upright. Send: the message goes with both.
   - Drop a file from the Finder on the list, and paste a screenshot
     (⌘⇧⌃4) in the box: each is added. Copy cells in Numbers and paste:
     the text pastes, and no file is added.
   - Add a file, then quit the Wi-Fi before it finishes: the tile waits
     (a clock, or "Waiting") and the line under the box says you are
     offline. Turn the Wi-Fi back on: it finishes by itself. Turn it off
     again and press Send with the file ready: the message waits to send
     with its file and goes once you are back.
   - Make an upload fail (start a large file, then rename it in the
     Finder): the tile says **Upload failed.** with **Try again**. Rename
     it back and press Try again: it uploads again from the start.
   - With VoiceOver on, move through the tray: each tile is read with its
     name and where it stands ("report.pdf, uploading 40%"), and a
     problem is read once when it appears.

9. **Files in messages.** Signed in, in a channel with a message of files:
   - Press a PDF's card: it downloads with its bar, Finder shows it, and
     with VoiceOver on the card is read with its kind and size, and
     "report.pdf downloaded." is read once when it is done. Quit the
     Wi-Fi and press another card: it says **Download failed. Try again**
     (and VoiceOver reads that it could not be downloaded). Turn the
     Wi-Fi back on and press it: it downloads.
   - Open a picture large, then delete its message from another computer:
     the large view closes. Open it again offline: it says the picture
     could not be loaded with **Try again**, and its tile in the list
     still shows its picture.
   - Open the thread panel on a message with one wide picture: it shows
     whole, scaled down, not cropped at the sides.
   - With **Reduce motion** on (System Settings › Accessibility ›
     Display), a GIF stands still in its tile, and the large view shows
     it still with **Play**, which starts it.
   - It needs a third account: in a conversation of two accounts that
     holds a message with a file, add the third, sharing the history. In
     the new conversation that message shows "1 file was not carried
     over." under it.

## Pull a bad release back

**Actions** > **Withdraw release** > **Run workflow**, from the branch
`main`, **action**: `go-back`, **version**: the earlier published
version to offer again, such as `1.1.0`. You can go back only to a
version that was live and was never marked withdrawn. Only a version that a later release replaced has
a copy of its feed: that release saved the feed it replaced. The workflow
checks that `https://work.zeke.so` serves that version's update zips as
its copy describes them and as installed apps accept them (requested as
their client requests, each must arrive unencoded with a
`content-length`, judged by their own rule), writes a permanent withdrawal marker
(`Zeke-<version>-withdrawn`) for the withdrawn version and every version
it skips over, checks that the server serves each, puts the copy back as
the feed and reads it back (`scripts/release-withdraw.sh`). Installed
apps refuse a marked version whatever a feed announces.

What it does, and does not do:

- Apps on a version older than the withdrawn one stop being offered it,
  and the download page offers the earlier version again. An app that
  already downloaded it drops it when the person clicks **Restart to
  update** or checks for updates (**Check now** in Settings › Updates,
  or **Check for Updates…**), since the feed no longer
  announces it.
- Apps that already installed the withdrawn version stay on it: an app
  never installs an older version. They move on only when a higher
  version is released.
- Nothing is deleted. The withdrawn version's files stay in the bucket
  for ever (anyone with the address can still download them), and its
  number is spent.
- It goes back only to a version that a later release replaced and
  that has no marker. So the first release cannot be withdrawn (no
  version came before it), and once a version is marked, no withdrawal
  can return to it. It refuses a version that is not lower than the
  published one, one with no copy, and one with a marker. Only a release
  moves the feed past a withdrawal.
- A run that stops after writing the markers and before replacing the
  feed leaves the version still offered marked as withdrawn: installed
  apps already refuse it, the download page offers no download, and no
  withdrawal can go back to it. Run the workflow again to finish the
  withdrawal.

**Mark one version.** When you stopped a release on purpose after its
files were uploaded, or a version the feed names must stop at once (a
stopped build someone announced with the upload token, say): mark that
version so no app can ever be offered it. Run the same workflow with
**action**: `mark` and **version**: that version. It writes the
version's permanent withdrawal marker, checks that the server serves it,
and leaves the feed alone; it never reads the feed to decide, since the
upload token can rewrite it. Installed apps ask for the marker before
every download and at **Restart to update**, so they refuse the version
at once, and the download page stops offering it. Only after the marker
is written does the run read the feed, so a slow server never delays the
marker: when the feed names the marked version, the run warns that nobody is offered any update
until you repair the feed: go back with `go-back`, or release a fix. It
refuses only a version the bucket holds no file of; a version marked
already is left as it is, and the run succeeds. A marked version is spent
like any other: the next release must be higher.

Then **fix forward**: fix the problem in a pull request with a version
**higher than the withdrawn one**, not merely higher than the version
offered again: a Mac that installed the withdrawn version takes only a
higher one, and those are the Macs the fix is for. The `release` job
refuses any other version.

## If the certificate expires, is revoked or leaks

**The designated requirement.** An installed app accepts an update only
if the new app satisfies the running app's designated requirement. See it
with:

```sh
codesign -d -r- /Applications/Zeke.app
```

For a Developer ID build it reads like
`identifier "so.zeke.desktop" and anchor apple generic and … certificate leaf[subject.OU] = <Team ID>`:
it names the bundle id and the team, not the certificate. So:

- **A new Developer ID Application certificate of the same team** keeps
  updates working. Make it as in step 1 and replace the two certificate
  secrets.
- **Moving to another Apple team** strands every installed app: none of
  them accepts an update signed by the new team, and each person has to
  download and install the new build by hand. Do not change teams.

**Expiry.** Per Apple, people "can still download, install, and run
versions of your Mac applications that were signed with this
certificate", but a new certificate is needed to sign anything new
([Apple](https://developer.apple.com/help/account/certificates/certificates-overview/)).
The Release workflow fails at signing until the secrets hold a new
certificate. The expiry date shows in Keychain Access and under
**Certificates**; make the next certificate before it.

**Revocation.** An app signed with a revoked certificate "can no longer be
installed nor launch if it's already installed"
([Apple](https://developer.apple.com/support/developer-id/)). That
includes every genuine copy of Zeke signed with it: revoking our own
certificate stops every installed Zeke signed with it, and people must
download a new build. Revoke only when the certificate's key has leaked:
**Certificates, Identifiers & Profiles** > **Certificates**, select it,
**Revoke**, and **Revoke** again (Account Holder or Admin,
[Apple](https://developer.apple.com/help/account/certificates/revoke-a-certificate)).
Apple's documentation also asks to report a compromised key to
`product-security@apple.com`; notarisation keeps an audit trail, and Apple
can revoke the tickets of builds you did not make
([Apple](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)).
Then make a new certificate (step 1) and release a new version.

**If a secret leaks**, replace it and update its GitHub secret:

| Leaked                                | Do                                                                                                                                                                                                                      |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The `.p12` and its password           | Revoke the certificate (above), make a new one, release.                                                                                                                                                                |
| The App Store Connect API key (`.p8`) | Revoke it in **Users and Access** > **Integrations** > **Team Keys**, generate a new one (step 2). Nothing installed is affected.                                                                                       |
| The R2 token                          | Delete it under **R2 object storage** > **API Tokens**, create a new one (step 3). Then compare the feed with the last release: published files cannot have changed, but the feed can, and markers can have been added. |
| GitHub admin or tag rights            | Remove them, review the ruleset, the environment and recent **Release** runs.                                                                                                                                           |

## Remove the app's update leftovers

The updater's downloads and Squirrel.Mac's work folder live in
`~/Library/Caches`; `packaged-app.md` lists them with everything else to
remove.
