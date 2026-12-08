import {
  SlackConnectFinished,
  SlackConnectStarted,
  slackDmReadScopes,
  slackDmWriteScopes,
  workspaceSlackConnectPath,
} from "@zeke/shared";
import { Effect } from "effect";
import { fakeGrantedScopes } from "./fakeSlack.ts";
import { callback, finish, pageCode, type SlackTeam } from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bodyText, expectJson, jsonRequest } from "./testRoutes.ts";

// Shared by the Slack DM discovery and promotion tests.

export const dmAllScopes = `${fakeGrantedScopes},${slackDmReadScopes.join(",")},${slackDmWriteScopes.join(",")}`;

export const connectWithDms = (
  team: SlackTeam,
  session: TestSession,
  person: { readonly id: string; readonly teamId: string },
  grantedScopes = dmAllScopes,
) =>
  Effect.gen(function* () {
    const started = yield* expectJson(
      yield* team.fetchSlack(
        workspaceSlackConnectPath(team.workspaceId),
        jsonRequest("POST", session.token, {
          purpose: "own",
          desktopBuild: "development",
          dms: true,
        }),
      ),
      200,
      SlackConnectStarted,
    );
    const url = new URL(started.authorizeUrl);
    const state = url.searchParams.get("state") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const code = team.slack.approve(person, redirectUri, grantedScopes);
    const page = yield* callback(team, { code, state });
    const html = yield* bodyText(page);
    const { code: finishCode } = pageCode(html);
    return yield* expectJson(yield* finish(team, session, finishCode), 200, SlackConnectFinished);
  });

export const seedBasePeople = (team: SlackTeam) => {
  const teamId = team.slack.teams.test.id;
  team.slack.addUser({
    id: team.slack.people.ada.id,
    teamId,
    realName: "Ada Lovelace",
    email: team.ada.user.email,
  });
  team.slack.addUser({
    id: team.slack.people.linus.id,
    teamId,
    realName: "Linus Torvalds",
    email: team.linus.user.email,
  });
  team.slack.addUser({
    id: "U0000GRA99",
    teamId,
    realName: "Grace Hopper",
    email: team.grace.user.email,
  });
};
