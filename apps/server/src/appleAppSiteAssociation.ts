import { mobileBundleId } from "@zeke/shared/desktopSignIn";
import { Config, Context, Effect, Option } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/**
 * The file iOS reads to open the server's links in the mobile app
 * (Universal Links). It names the app as `<Apple team ID>.<bundle ID>`.
 *
 * `APPLE_TEAM_ID` is optional non-secret config from Infisical
 * (`alchemy.run.ts`), read only on a server with a database (other stages
 * use {@link AppleAppSiteAssociation.none}). When unset or blank, the server
 * has no such file and the path is the plain 404. A value that is not a team
 * ID stops the start.
 */

export const appleAppSiteAssociationPath = "/.well-known/apple-app-site-association";

export const appleTeamIdConfigName = "APPLE_TEAM_ID";

const appleTeamIdPattern = /^[A-Z0-9]{10}$/;

/** The links iOS hands to the app: invites and message permalinks. */
const universalLinkComponents = [
  { "/": "/invite" },
  { "/": "/invite/*" },
  { "/": "/workspaces/*/channels/*/messages/*" },
];

/**
 * The Apple team ID whose app opens the server's links, or `None` for a
 * server without the file.
 */
export class AppleAppSiteAssociation extends Context.Service<
  AppleAppSiteAssociation,
  Option.Option<string>
>()("@zeke/server/AppleAppSiteAssociation") {
  static readonly none = AppleAppSiteAssociation.of(Option.none());
}

/** The team ID in a raw `APPLE_TEAM_ID`, trimmed; dies on a value that is not one. */
export const appleTeamIdOf = (
  value: Option.Option<string>,
): Effect.Effect<Option.Option<string>> => {
  if (Option.isNone(value) || value.value.trim() === "") {
    return Effect.succeedNone;
  }
  const teamId = value.value.trim();
  if (!appleTeamIdPattern.test(teamId)) {
    // The value is never logged: say only what shape it must have.
    return Effect.die(
      new Error(`${appleTeamIdConfigName} must be 10 upper-case letters or digits.`),
    );
  }
  return Effect.succeedSome(teamId);
};

/** Reads optional `APPLE_TEAM_ID` from Config / Infisical. */
export const readAppleAppSiteAssociation = Effect.gen(function* () {
  const raw = yield* Config.option(Config.String(appleTeamIdConfigName));
  return AppleAppSiteAssociation.of(yield* appleTeamIdOf(raw));
});

/** The file's JSON for the team `teamId`. */
export const appleAppSiteAssociationOf = (teamId: string) => ({
  applinks: {
    details: [
      {
        appIDs: [`${teamId}.${mobileBundleId}`],
        components: universalLinkComponents,
      },
    ],
  },
});

/** `GET /.well-known/apple-app-site-association`: the file, or 404 without a team ID. */
export const appleAppSiteAssociationResponse = Effect.gen(function* () {
  const teamId = yield* AppleAppSiteAssociation;
  if (Option.isNone(teamId)) {
    return HttpServerResponse.text("Not found", { status: 404 });
  }
  return HttpServerResponse.text(JSON.stringify(appleAppSiteAssociationOf(teamId.value)), {
    contentType: "application/json; charset=utf-8",
    headers: {
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
});
