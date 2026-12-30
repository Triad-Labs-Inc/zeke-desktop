import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Infisical from "@alchemy.run/infisical";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
import { Effect, Layer } from "effect";
import { declareProductionDomain } from "./apps/server/src/productionDomain.ts";
import Server from "./apps/server/src/Server.ts";
import { chooseDatabaseKind, planDatabaseKind } from "./apps/server/src/serverDatabase.ts";

/**
 * Every cloud resource Zeke Desktop runs on. `alchemy deploy` creates them
 * in the Cloudflare account of the person running it.
 *
 * The deployed `prod` stage also gets PlanetScale Postgres
 * (`apps/server/src/productionDatabase.ts`) and its public address
 * (`apps/server/src/productionDomain.ts`); see
 * `docs/operations/production-deploy.md`. No other stage declares a
 * PlanetScale resource, so only a `prod` deploy asks for PlanetScale
 * credentials: providers resolve credentials on their first cloud call.
 */
export default Alchemy.Stack(
  "ZekeDesktop",
  {
    // Each collection brings its own HTTP client; the Stack provides
    // everything else they need, so neither depends on the other.
    // @effect-diagnostics-next-line layerMergeAllWithDependencies:off
    providers: Layer.mergeAll(Cloudflare.providers(), Planetscale.providers()),
    state: Cloudflare.state(),
    // Secrets come from Infisical project `zeke-desktop`: environment `prod`
    // exactly when the Worker gets the production database, `dev` for
    // everything else, so `alchemy dev` reads `dev` on every stage, `prod`
    // included. Alchemy logs in with the machine identity stored in the
    // Alchemy profile (`alchemy profile edit --add Infisical`), or, in the
    // deploy workflow, through GitHub's OIDC token. Only a Worker with a
    // database binds secrets: the three sign-in secrets, read in
    // `apps/server/src/Server.ts`, the optional PostHog transactional email
    // secret (`POSTHOG_PROJECT_SECRET_API_KEY`) and its optional non-secret
    // config (`POSTHOG_HOST`, `EMAIL_FROM`) in `apps/server/src/email/emailSetUp.ts`,
    // the optional PostHog project token of product analytics and error
    // tracking (`POSTHOG_PROJECT_TOKEN`, `phc_...`, with the optional
    // non-secret `POSTHOG_INGEST_HOST`) in
    // `apps/server/src/analytics/analyticsSetUp.ts`, which also turns on the
    // `/ingest` proxy, the optional non-secret `APPLE_TEAM_ID` of the mobile app's Universal
    // Links in `apps/server/src/appleAppSiteAssociation.ts`, the optional
    // non-secret `ANDROID_APP_LINK_SHA256_FINGERPRINTS` of Android App Links
    // in `apps/server/src/androidAssetLinks.ts`, the optional APNs credentials
    // of iOS pushes (`APNS_KEY_P8`, a secret, with `APNS_KEY_ID`,
    // `APNS_TEAM_ID` and `APNS_BUNDLE_ID`) in `apps/server/src/push/apnsSetUp.ts`,
    // the optional FCM credentials of Android pushes (`FCM_PRIVATE_KEY`, a
    // secret, with `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL` and `FCM_BUNDLE_ID`)
    // in `apps/server/src/push/fcmSetUp.ts`, the four optional Slack secrets and
    // `SLACK_READ_MARKS`, the optional switch of read marks' scopes, and
    // `SLACK_BOT`, the switch of the Zeke Sync bot (`off` unless `on`),
    // neither a secret (all in `apps/server/src/slack/slackSetUp.ts`), and
    // `CONNECTED_AGENTS`, the switch of apps signing in through OAuth, no
    // secret either (`off` in production and `on` elsewhere unless set, in
    // `apps/server/src/connectedAgents/connectedAgentsSwitch.ts`). The
    // switches are read through `Config`, like `ZEKE_PUBLIC_URL`, so a value
    // in the shell that runs `alchemy dev` or a deploy counts as much as
    // Infisical's and flips it, and a value other than `on` or `off` stops
    // the start.
    secrets: ({ stage, alchemyContext }) => [
      Infisical.Secrets({
        project: "zeke-desktop",
        environment:
          chooseDatabaseKind({ dev: alchemyContext.dev, stage }) === "production" ? "prod" : "dev",
      }),
    ],
  },
  Effect.gen(function* () {
    const server = yield* Server;
    if ((yield* planDatabaseKind) !== "production") {
      return { serverUrl: server.url.as<string>() };
    }
    // The `prod` Worker has no `workers.dev` address: its only URL is the
    // public one, which this domain serves.
    return yield* declareProductionDomain(server.workerName);
  }),
);
