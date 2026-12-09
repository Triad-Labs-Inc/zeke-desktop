# Deploying production

How to put the server on the internet at `https://work.zeke.so`: the
`prod` stage of the Alchemy Stack, with PlanetScale Postgres behind
Cloudflare Hyperdrive and Google sign-in. Every deploy runs from the
**Deploy production** workflow (`.github/workflows/deploy-production.yml`);
nobody deploys `prod` from their own computer.

> **Not run anywhere yet.** None of this has been deployed. Nothing below has
> run against Cloudflare, PlanetScale, Infisical or GitHub Actions: the
> PlanetScale resources, the Cloudflare for SaaS address, the deploy
> workflow, the API token permissions, the restore steps and the cost
> figures are from the providers' documentation and Alchemy's source. What
> has run: the committed migrations under Alchemy's migration runner on an
> empty Postgres, compared with `drizzle-kit migrate`
> (`packages/db/test/alchemyMigrations.test.ts`), and the server's
> read-and-write role working in the result. Expect to fix something on the
> first deploy, and read each step's output.
>
> The releases bucket adds four things only a deploy can prove: that the
> bucket's binding resolves in the running Worker as declared, that
> Alchemy's R2 provider code stays out of the Worker's bundle, that a
> 150 MB file streams through the Worker at `/download/mac/`, and that
> Cloudflare passes the feed, markers and archives there uncompressed and
> with their `content-length` (they say `no-transform`): an installed app
> cancels any of them that arrives otherwise, and would never update. A
> `GET` shows it (a `HEAD` cannot), asking for the encodings the app asks
> for, since curl asks only for those its own build supports:
> `curl -s -H 'accept-encoding: gzip, deflate, br, zstd' -D - -o /dev/null https://work.zeke.so/download/mac/latest-mac.yml`,
> and the same for `Zeke-<version>-arm64-mac.zip`, must each show
> `content-length`, no `content-encoding`, no `transfer-encoding: chunked`,
> and `cache-control` with `no-transform` (`releases.md`, "Verify a
> release"). The download routes have run only
> in tests, with a fake store.

What the Stack creates for `prod` and why is in the code:
`alchemy.run.ts`, `apps/server/src/serverDatabase.ts` (which kind of
database a Worker gets, and the deploy's order),
`apps/server/src/productionDatabase.ts` (PlanetScale),
`apps/server/src/productionDomain.ts` (the address) and
`apps/server/src/downloads/releasesBucket.ts` (the bucket the Mac app's
releases live in) and `apps/server/src/files/messageFilesBucket.ts` (the
private bucket of message files, with the hourly sweep's Cron Trigger:
`message-files.md`). `alchemy dev` and every other stage never create or
ask for anything at PlanetScale, have no releases bucket, and answer 404
at `/download`. `alchemy dev` gets a message files bucket of its own,
Alchemy's local stand-in on this machine's disk; every other stage has no
database and so no message files bucket.

**The releases bucket**, `zeke-desktop-releases`, holds every published
DMG, update zip and feed of the Mac app (`releases.md`). It is protected
(`RemovalPolicy.protect()`, an explicit name), has no public access (no
`r2.dev` address, no custom domain: only the Worker reads it), and carries
an indefinite lock on the prefix `mac/Zeke-`. While that rule exists, R2
refuses to overwrite or delete any published file, whoever asks, and the
bucket cannot be emptied
([Cloudflare](https://developers.cloudflare.com/r2/buckets/bucket-locks/)).
Published files therefore stay for ever, and storage only grows.

**Where the Worker runs**: the `prod` Worker handles requests in the
Cloudflare data centre closest to AWS us-east-1, where the database is
(`productionWorkerPlacement` in `apps/server/src/serverDatabase.ts`),
because a request makes several database calls in a row. A far-away
person's request still enters Cloudflare nearby and is forwarded once.
Placement moves only the Worker's request handler
([Cloudflare](https://developers.cloudflare.com/workers/configuration/placement/)):
a workspace's room (a Durable Object) stays where it was created, and a
new one is created near where the Worker runs
([Cloudflare](https://developers.cloudflare.com/durable-objects/reference/data-location/)).
The deploy that first turns placement on plans a change to the Worker
`Server` only.

The order: deploy first (this page), then create the R2 upload token and
the rest of `releases.md`'s setup, then the first release.

## What it costs

| What                                                                             | Monthly                                                                         |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Cloudflare Workers Paid plan (recommended, step 2.1)                             | $5                                                                              |
| PlanetScale Postgres, PS-5, one node (step 1)                                    | $5                                                                              |
| Cloudflare for SaaS: 100 custom hostnames included, we use 1                     | $0 (then $0.10 per hostname)                                                    |
| PlanetScale backups: the default schedule, and storage up to twice the disk size | included                                                                        |
| A daily backup kept 7 days (step 9.2)                                            | billed by PlanetScale beyond the included storage; check the Backups page       |
| R2, the releases bucket: about 0.5 GB per release, kept for ever                 | $0 for about the first 20 releases (10 GB-month free), then $0.015 per GB-month |
| R2, the message files bucket: what people send (`message-files.md`)              | $0.015 per GB-month, sharing the free 10 GB-month                               |

R2's free tier also covers 1 million Class A (writes) and 10 million
Class B (reads) operations a month, and R2 charges nothing for egress, so
downloads cost nothing extra.

Sources: [Cloudflare for SaaS plans](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/),
[R2 pricing](https://developers.cloudflare.com/r2/pricing/),
[PlanetScale pricing](https://planetscale.com/pricing),
[PlanetScale backups](https://planetscale.com/docs/postgres/backups).

## 1. PlanetScale

1. Sign in at [planetscale.com](https://planetscale.com) and pick (or create)
   the organization that will own the database. Note its URL name, the part
   after `app.planetscale.com/`: that is `PLANETSCALE_ORGANIZATION`.
2. Add a payment method under **Settings > Billing**. The deploy creates a
   PS-5 database, single node: **$5 a month**.
3. Create a service token: **Settings > Service tokens > New service
   token**, name it `zeke-desktop-deploy`, **Create service token**. Copy the
   **token ID** and the **token** now; the token is shown once. Do not paste
   them anywhere but GitHub (step 6).
4. On the token's page, give it these organization permissions and **Save
   permissions**: `read_organization`, `read_databases`, `create_databases`.
   A token that creates a database gets access to that database
   automatically. Do not grant `delete_databases`.

The database is created by the first deploy, in the `us-east` region
(`productionDatabaseRegion` in `apps/server/src/productionDatabase.ts`).
**Decide the region before the first deploy**: choose the region closest to
most people using Zeke. A database cannot move: changing the region, the
replicas or the CPU architecture later means a new database, which the
Stack refuses (deletion protection, an explicit name and
`RemovalPolicy.protect()`). Changing the size is done in place.

Unconfirmed: PlanetScale's documentation does not say which permissions
cover what every deploy asks of it. Every reconcile of the database also
reads and changes its settings and its cluster size, the server's role is
created and deleted as a Postgres role, and every migration run creates a
temporary role and deletes it afterwards (`PostgresDatabase.ts` and
`PostgresMigrations.ts` in `@alchemy.run/planetscale`). If the first deploy
fails at `ProductionDatabase`, `ProductionServerRole` or the migrations
with a permission error, add the database-level permissions
`read_database`, `write_database`, `read_branch` and
`connect_production_branch` for the `zeke-desktop` database on the token's
page, and run the workflow again; the error names the API call if more is
needed.

## 2. Cloudflare

You need two zones in mind: `zeke.so`, whose DNS stays at Namecheap, and a
**SaaS zone**: another domain of yours that is already on Cloudflare
(its nameservers point at Cloudflare). The SaaS zone serves `work.zeke.so`
for us; its own hostnames are not touched. Its name stays out of the
repository: it is the GitHub secret `ZEKE_SAAS_ZONE` (step 6). Keeping it
as a secret masks it in public workflow logs, though a DNS lookup of
`work.zeke.so` still shows it.

Why not something simpler: a Worker custom domain needs `zeke.so` itself on
Cloudflare; a partial (CNAME) setup of `zeke.so` needs the Business plan;
delegating only `work.zeke.so` by NS records needs Enterprise; and a CNAME
straight to `workers.dev` fails with error 1014 (Cloudflare refuses a
CNAME across accounts to its own hostnames).

1. **Workers plan.** Dashboard > **Workers & Pages** > **Plans**: choose
   **Workers Paid**, **$5 a month**. Recommended: the Free plan works, but
   allows 100,000 Hyperdrive queries a day and about 20 origin
   connections, and limits Durable Objects per day. Hyperdrive is included
   in both.
2. **Enable Cloudflare for SaaS on the SaaS zone.** Select the SaaS zone >
   **SSL/TLS** > **Custom Hostnames** > **Enable**, then enter payment
   information when asked. 100 custom hostnames are included on the Free,
   Pro and Business plans; each one after costs $0.10 a month. We use one.
   ([Enable](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/enable/))
   Leave the **Fallback Origin** empty: the deploy sets it. If the zone
   already has a fallback origin, the deploy stops rather than replace it.
3. **The SaaS zone must not already have** a DNS record named
   `zeke-fallback.<SaaS zone>`; the deploy creates it (an originless
   `AAAA 100::`, proxied).
4. **Account ID.** On the account's home page, **Account ID** in the right
   column (or the zone's **Overview** page, under **API**). That is
   `CLOUDFLARE_ACCOUNT_ID`.
5. **API token.** **My Profile** > **API Tokens** > **Create Token** >
   **Create Custom Token**. Name it `zeke-desktop-deploy` and add:
   - Account > **Workers Scripts** > Edit (the Worker, its Durable Objects,
     and Alchemy's state store Worker)
   - Account > **Hyperdrive** > Edit
   - Account > **Secrets Store** > Edit (Alchemy's state store keeps its
     token there)
   - Account > **Account Settings** > Read
   - Account > **Workers R2 Storage** > Edit (the releases bucket and its
     lock)
   - Zone > **Zone** > Read
   - Zone > **Workers Routes** > Edit
   - Zone > **DNS** > Edit
   - Zone > **SSL and Certificates** > Edit (custom hostnames and the
     fallback origin)

   Under **Account Resources**, include only your account; under **Zone
   Resources**, include only the SaaS zone. **Continue to summary** >
   **Create Token**, and copy the token: it is shown once. That is
   `CLOUDFLARE_API_TOKEN`.

   Unconfirmed: this list comes from what the Stack creates, not from a
   run. If a step of the first deploy fails with an authorization error,
   the message names the API call; add the matching permission to the
   token (**Edit** on the token's row) and run the workflow again.

6. **R2.** The account needs an R2 subscription before the first deploy
   creates the bucket: **Storage & databases** > **R2** > **Overview**, and
   complete the checkout
   ([Cloudflare](https://developers.cloudflare.com/r2/get-started/)). It is
   free to start, within the free tier above. Unconfirmed: whether the
   checkout asks for a payment method on an account that already pays for
   Workers.

## 3. Namecheap

One record, which points `work.zeke.so` at the SaaS zone. You can add it
before the first deploy, since you know the target:
`zeke-fallback.<SaaS zone>`. The deploy also prints it, as
`publicHostnameCname`.

**Domain List** > `zeke.so` > **Manage** > **Advanced DNS** > **Host
Records** > **Add New Record**:

| Type         | Host   | Value                        | TTL       |
| ------------ | ------ | ---------------------------- | --------- |
| CNAME Record | `work` | `zeke-fallback.<SaaS zone>.` | Automatic |

Once the record exists and the deploy has created the custom hostname,
Cloudflare validates the hostname and issues its certificate by HTTP by
itself, usually within minutes. Until then `https://work.zeke.so` does not
answer. (Cloudflare can also validate by TXT records before the CNAME
exists, to avoid that gap; with no users yet, the gap does not matter.)

## 4. Google

A second OAuth client, in the same Google Cloud project as the local one.

1. Open [Google Auth Platform](https://console.cloud.google.com/auth), then
   **Clients**, then **Create client**. **Application type**: Web
   application. **Name**: `Zeke production`.
2. **Authorized JavaScript origins**: `https://work.zeke.so`.
3. **Authorized redirect URIs**: `https://work.zeke.so/api/auth/callback/google`.
4. **Create**, and copy the **Client ID** and the **Client secret**. They go
   to Infisical only (step 5).
5. **Audience** > **Publish app**, so the app is **In production**. The
   server asks only for `openid`, `email` and `profile`, which need no
   verification: there is no unverified-app screen and no 100-user cap
   ([policy](https://developers.google.com/identity/protocols/oauth2/production-readiness/policy-compliance),
   [unverified apps](https://support.google.com/cloud/answer/15549945)).
   Showing the app's name and logo on Google's screen needs brand
   verification, which needs a verified domain, a public home page and a
   privacy policy ([brand verification](https://support.google.com/cloud/answer/15549049),
   [requirements](https://support.google.com/cloud/answer/13464321)); it can
   come later.

## 5. Infisical

1. In the project `zeke-desktop`, environment **Production** (slug `prod`),
   add three secrets:
   - `GOOGLE_CLIENT_ID`: the client ID from step 4.
   - `GOOGLE_CLIENT_SECRET`: the client secret from step 4.
   - `BETTER_AUTH_SECRET`: a new random value, made on your computer with
     `openssl rand -base64 32` and pasted straight into Infisical. Never
     reuse the `dev` value, and do not save it anywhere else.

   A missing secret fails the plan before anything changes. Do not add
   `ZEKE_PUBLIC_URL` there: production never reads it, its address is fixed
   in code.

   Optionally, for the iOS app's Universal Links, add `APPLE_TEAM_ID`: the
   10-character Team ID of the Apple Developer account that signs the app
   (**Membership details** in Apple's developer portal). The server then
   serves `/.well-known/apple-app-site-association` for that team's
   `so.zeke.mobile`; without it that path is a 404. Any other shape of value
   stops the start.

   Optionally, for the iOS app's push notifications, add all three of:
   - `APNS_KEY_P8`: an APNs authentication key, made in Apple's developer
     portal (**Certificates, Identifiers & Profiles** > **Keys**, with
     **Apple Push Notifications service** enabled): the whole `.p8` file,
     `-----BEGIN PRIVATE KEY-----` to `-----END PRIVATE KEY-----`. Its line
     breaks may be pasted as they are or written as `\n`.
   - `APNS_KEY_ID`: that key's 10-character Key ID.
   - `APNS_TEAM_ID`: the same Team ID as `APPLE_TEAM_ID`.

   `APNS_BUNDLE_ID` is optional. Unset, or `so.zeke.mobile`, pushes go to
   both the App Store app and the development app (`so.zeke.mobile.dev`),
   each to its own bundle's topic; any other value (a fork's own app) is
   the only one sent to. With none of the three set, phones still register
   but no push is sent; setting only some of them, or a malformed one,
   stops the start without printing the key. One key serves both of Apple's
   gateways: each device says whether it is a `production` (TestFlight,
   App Store) or `sandbox` (development) build.

2. A machine identity for GitHub Actions: **Organization** > **Access
   Control** > **Identities** > **Create identity**, name
   `zeke-desktop-github-deploy`. On the identity, remove **Universal Auth**
   and add **OIDC Auth** with:
   - **OIDC Discovery URL** and **Issuer**:
     `https://token.actions.githubusercontent.com`
   - **Subject**: `repo:<owner>/<repository>:environment:production`
     (the GitHub owner and repository of this project), so only jobs of
     the `production` environment can log in.
   - **Audiences**: `https://github.com/<owner>`, GitHub's default audience.
3. In the project `zeke-desktop`, **Access Control** > **Machine
   Identities** > **Add identity**: the identity above, with a role that
   can only read secrets of the **Production** environment.
4. Copy the identity's **ID**: that is `INFISICAL_IDENTITY_ID`. GitHub
   stores no Infisical secret: the workflow logs in with GitHub's OIDC
   token.

## 6. GitHub

**Settings** > **Environments** > **New environment**, name `production`:

1. **Required reviewers**: nothing to do while the repository is private.
   On GitHub Free, Pro and Team plans they work only for public
   repositories, so the gate is the workflow's own `action` choice: a run
   deploys only when started with `deploy` (step 7). Once the repository
   is public, add yourself (and anyone else who may approve a production
   deploy) as an extra: every run, plan or deploy, then also waits for one
   approval before it starts.
2. **Deployment branches and tags**: **Selected branches and tags**, add
   `main`. The workflow also refuses any other ref itself.
3. **Environment secrets** (**Add environment secret** — all seven are
   stored as secrets so GitHub masks them in public workflow logs):
   - `CLOUDFLARE_API_TOKEN` (step 2.5)
   - `PLANETSCALE_API_TOKEN_ID` (step 1.3)
   - `PLANETSCALE_API_TOKEN` (step 1.3)
   - `CLOUDFLARE_ACCOUNT_ID` (step 2.4)
   - `PLANETSCALE_ORGANIZATION` (step 1.1)
   - `INFISICAL_IDENTITY_ID` (step 5.4)
   - `ZEKE_SAAS_ZONE`: the SaaS zone's name, such as `example.com`

## 7. The first deploy

1. **Actions** > **Deploy production** > **Run workflow**, branch `main`,
   **action** `plan`. The run checks every credential is set, makes sure
   Alchemy's state store exists, and prints the plan. The state store is
   Alchemy's bookkeeping (a Worker and a Secrets Store entry in the
   Cloudflare account), the one thing created before any plan is shown; it
   already exists in an account where `alchemy dev` has run. The run's
   summary, and the end of the plan step's log, show the **planned
   commit**: the full SHA of the `main` commit it planned.
2. Read the plan: the first one creates `ProductionDatabase`,
   `ProductionServerRole`, the Hyperdrive connection `Database`, the
   Worker `Server` and its room namespace, `ProductionFallbackRecord`,
   `ProductionFallbackOrigin`, `ProductionHostname`, `ProductionRoute`,
   `ReleasesBucket` and `MessageFilesBucket`, and the Worker's Cron Trigger
   for the message files sweep. It must delete nothing. If anything looks wrong, stop here.
3. **Run workflow** again on `main`, **action** `deploy`, **planned_commit**
   the SHA from step 1, and tick **skip_public_check** (the first deploy
   cannot pass the final check until the Namecheap record and the
   certificate are active). The run stops before it touches anything when
   `main` has moved past that commit: then plan again. A deploy run
   computes the plan twice, in its plan step and again inside
   `alchemy deploy`, which prints it before applying it: read that second
   one, the plan that counts. Creating the database takes ten to fifteen
   minutes; the migrations run before the Worker is uploaded. At the end
   the deploy step prints `serverUrl`, `publicHostnameCname` (the Namecheap
   record of step 3), `publicHostnameStatus` and `publicCertificateStatus`.
4. Add the Namecheap record now if you have not (step 3).

Every later deploy: **Run workflow** with **action** `plan`, read the plan
and note the planned commit, then run it again with **action** `deploy`
and that commit as **planned_commit**, ticking nothing, and read the
deploy step's plan too. A plan that wants to replace or delete
`ProductionDatabase` fails on its own (`RemovalPolicy.protect()`). Once the
repository is public and the environment has required reviewers, each run
also waits for one approval.

## 8. Check that it worked

1. `https://work.zeke.so/health` shows `"database": "ok"`. It answers 200
   in every case: `"unreachable"` means the Worker runs but cannot use the
   database, and `"none"` means the Worker is not the `prod` one. If the
   page does not load, the hostname or certificate is not active yet: in
   the SaaS zone, **SSL/TLS** > **Custom Hostnames** shows both statuses.
2. `https://work.zeke.so/sign-in` signs you in with Google and shows your
   name.
3. A desktop development run against production:
   `ZEKE_SERVER_URL=https://work.zeke.so pnpm --filter @zeke/desktop dev`,
   sign in, create a workspace, send a message. (An installed build talks only to production:
   `installedServerAddress` in
   `apps/desktop/src/main/accounts/serverAddress.ts` is
   `productionServerOrigin`. See `packaged-app.md`.)
4. `https://work.zeke.so/download` shows "No download is available right now."
   until the first release (`releases.md`).
5. `curl -s -o /dev/null -D - https://work.zeke.so/health | grep -i cf-placement`
   shows a value such as `remote-IAD` when asked from far away (`local-…`
   with an airport near Virginia when asked from nearby). No
   `cf-placement` header means placement is not active. Cloudflare says
   it may remove the header.

## 9. Roll back, and restore

### 9.1 A bad deploy

- **Code only.** Cloudflare dashboard > **Workers & Pages** > the
  server's Worker of the `prod` stage (its name contains `prod` and
  `server`) > **Deployments** > the previous version > **Rollback**.
  Immediate, and touches nothing else. The rollback holds until a deploy
  that changes the Worker: a deploy of unchanged code plans nothing for
  it. Fix `main` with a pull request and deploy, which uploads the fixed
  code.
- **Redeploy an earlier commit.** **Actions** > **Deploy production** >
  an earlier successful run > **Re-run all jobs** runs that run's commit.
  This works only when no migration was added since: migrations are
  forward-only, and Alchemy refuses to deploy a commit that lacks a
  migration the database has applied (`RewrittenMigrationHistoryError`),
  before the Worker changes. Otherwise revert the code with a pull request
  that keeps the migration, and deploy `main`.
- **Rolling back past a layer of the Slack bridge** stops that layer and
  leaves its work waiting; what each layer costs (messages written in
  Slack meanwhile, a post that can show twice) is in
  [slack-bridge.md](slack-bridge.md#4-rolling-back).
- **Every migration must work with the Worker before it**: add columns
  and tables; drop or rename only in a later deploy, once no deployed code
  uses them. The reason is beside the `ZEKE_DEPLOYED_AFTER_MIGRATION`
  binding in `connectServerDatabase` (`apps/server/src/serverDatabase.ts`).

### 9.2 Backups

PlanetScale backs up by default every 12 hours and keeps each backup for 2
days, with storage up to twice the disk size included, and can restore to
any point from the oldest backup to 5 minutes ago.

Add a daily backup kept 7 days: the database > **Backups** > **Add new
schedule** (organization admins only; retention beyond the included storage
is billed).

### 9.3 Restore

Not rehearsed. Do it once on purpose, before there is data anyone cares
about.

1. The database > **Backups** > select the backup > **Restore to new
   branch** > name it (for example `restored-2026-12-01`) > **Restore
   backup**. A restore always makes a new branch; `main` is untouched.
2. Production reads the branch its role belongs to: `main`, the
   database's default branch. To point production at the restored data,
   add both in `apps/server/src/productionDatabase.ts` in a pull request:
   `defaultBranch: "<restored branch>"` on `ProductionDatabase` and
   `branch: "<restored branch>"` on `ProductionServerRole`.
3. Deploy. The plan should show `ProductionDatabase` updated and
   `ProductionServerRole` replaced (a new role on the restored branch),
   then the Hyperdrive connection and the Worker updated. The restored
   branch carries its own `__alchemy_migrations` rows, so only the
   migrations newer than the backup run.
4. Check step 8. Writes made after the backup are not in the restored
   branch.

Unknowns to settle in the rehearsal: whether the restored branch needs the
same cluster size set by hand, and whether PlanetScale lets the default
branch change while it has a role on it.
