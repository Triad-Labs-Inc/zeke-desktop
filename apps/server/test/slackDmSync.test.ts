import { assert, describe, it } from "@effect/vitest";
import {
  InvalidWorkspaceRequest,
  SlackAccountNeeded,
  SlackConnection,
  SlackConnectFinished,
  SlackConnectStarted,
  SlackDmScopesMissing,
  SlackDmSyncDisabled,
  WorkspaceActionNotAllowed,
  slackDmReadScopes,
  slackDmWriteScopes,
  workspaceSlackAccountDisconnectPath,
  workspaceSlackConnectPath,
  workspaceSlackDmsPath,
  workspaceSlackDmsStartPath,
  workspaceSlackDmsStopPath,
  workspaceSlackPath,
} from "@zeke/shared";
import { Effect } from "effect";
import { fakeGrantedScopes, fakeSlackSetUp } from "./fakeSlack.ts";
import {
  callback,
  connectWorkspace,
  finish,
  pageCode,
  type SlackTeam,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, bodyText, expectJson, jsonRequest, timeout } from "./testRoutes.ts";

const dmReadOnlyScopes = `${fakeGrantedScopes},${slackDmReadScopes.join(",")}`;
const dmAllScopes = `${fakeGrantedScopes},${slackDmReadScopes.join(",")},${slackDmWriteScopes.join(",")}`;

const startOAuth = (
  team: SlackTeam,
  session: TestSession,
  body: { readonly purpose: "workspace" | "own"; readonly dms?: boolean },
) =>
  Effect.flatMap(
    team.fetchSlack(
      workspaceSlackConnectPath(team.workspaceId),
      jsonRequest("POST", session.token, {
        purpose: body.purpose,
        desktopBuild: "development",
        ...(body.dms === undefined ? {} : { dms: body.dms }),
      }),
    ),
    (response) => expectJson(response, 200, SlackConnectStarted),
  );

const completeOAuth = (
  team: SlackTeam,
  session: TestSession,
  person: { readonly id: string; readonly teamId: string },
  options: {
    readonly purpose?: "workspace" | "own";
    readonly dms?: boolean;
    readonly grantedScopes: string;
  },
) =>
  Effect.gen(function* () {
    const started = yield* startOAuth(team, session, {
      purpose: options.purpose ?? "own",
      ...(options.dms === undefined ? {} : { dms: options.dms }),
    });
    const url = new URL(started.authorizeUrl);
    const state = url.searchParams.get("state") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const code = team.slack.approve(person, redirectUri, options.grantedScopes);
    const page = yield* callback(team, { code, state });
    assert.strictEqual(page.status, 200);
    const html = yield* bodyText(page);
    const { code: finishCode } = pageCode(html);
    const finished = yield* expectJson(
      yield* finish(team, session, finishCode),
      200,
      SlackConnectFinished,
    );
    return {
      requestedScopes: (url.searchParams.get("user_scope") ?? "").split(","),
      finished,
    };
  });

describe("Slack DM sync OAuth & Settings routes", () => {
  it.live(
    "requests DM scopes only on personal OAuth with dms: true, activates on finish, and preserves scopes on reconnect",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectWorkspace(team, team.ada);

          // Regular own OAuth asks for NO DM scopes.
          const plainOwn = yield* startOAuth(team, team.linus, { purpose: "own" });
          const plainScopes = (
            new URL(plainOwn.authorizeUrl).searchParams.get("user_scope") ?? ""
          ).split(",");
          for (const scope of [...slackDmReadScopes, ...slackDmWriteScopes]) {
            assert.notInclude(plainScopes, scope);
          }

          // Workspace OAuth ignores dms: true (DM sync is strictly personal).
          const wsConnect = yield* startOAuth(team, team.ada, {
            purpose: "workspace",
            dms: true,
          });
          const wsScopes = (
            new URL(wsConnect.authorizeUrl).searchParams.get("user_scope") ?? ""
          ).split(",");
          for (const scope of [...slackDmReadScopes, ...slackDmWriteScopes]) {
            assert.notInclude(wsScopes, scope);
          }

          // Personal OAuth with dms: true asks for all 4 DM read scopes + 2 DM write scopes.
          const linusOAuth = yield* completeOAuth(team, team.linus, team.slack.people.linus, {
            dms: true,
            grantedScopes: dmAllScopes,
          });
          for (const scope of [...slackDmReadScopes, ...slackDmWriteScopes]) {
            assert.include(linusOAuth.requestedScopes, scope);
          }
          assert.strictEqual(linusOAuth.finished.connection.dmSync?.state, "active");
          assert.isTrue(linusOAuth.finished.connection.dmSync?.hasScopes);
          assert.isTrue(linusOAuth.finished.connection.dmSync?.discovering);

          // Declining optional DM scopes still connects cleanly while DM sync stays off.
          const maryDeclined = yield* completeOAuth(
            team,
            team.mary,
            { id: "U0000MAR01", teamId: team.slack.teams.test.id },
            { dms: true, grantedScopes: fakeGrantedScopes },
          );
          assert.strictEqual(maryDeclined.finished.connection.account?.status, "connected");
          assert.strictEqual(maryDeclined.finished.connection.dmSync?.state, "off");
          assert.isFalse(maryDeclined.finished.connection.dmSync?.hasScopes);

          // Linus reconnecting without specifying dms preserves his DM scopes.
          const linusReconnect = yield* startOAuth(team, team.linus, { purpose: "own" });
          const reconnectScopes = (
            new URL(linusReconnect.authorizeUrl).searchParams.get("user_scope") ?? ""
          ).split(",");
          for (const scope of slackDmReadScopes) {
            assert.include(reconnectScopes, scope);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "omits im:write and mpim:write from personal OAuth when SLACK_READ_MARKS=off",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* completeOAuth(team, team.ada, team.slack.people.ada, {
              purpose: "workspace",
              grantedScopes: fakeGrantedScopes,
            });
            const linusOAuth = yield* completeOAuth(team, team.linus, team.slack.people.linus, {
              dms: true,
              grantedScopes: dmReadOnlyScopes,
            });
            for (const scope of slackDmReadScopes) {
              assert.include(linusOAuth.requestedScopes, scope);
            }
            for (const scope of slackDmWriteScopes) {
              assert.notInclude(linusOAuth.requestedScopes, scope);
            }
            assert.strictEqual(linusOAuth.finished.connection.dmSync?.state, "active");
          }),
        { ...fakeSlackSetUp, askReadMarks: false },
      ),
    timeout,
  );

  it.live(
    "isolates per-person DM sync status on GET /slack and enforces start/stop/policy routes",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectWorkspace(team, team.ada);
          yield* completeOAuth(team, team.linus, team.slack.people.linus, {
            dms: true,
            grantedScopes: dmAllScopes,
          });

          // Ada sees her own DM sync state (off, no scopes) — never Linus's.
          const adaConn = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackConnection,
          );
          assert.isTrue(adaConn.workspace?.dmSync?.allowed);
          assert.isTrue(adaConn.workspace?.dmSync?.canChange);
          assert.strictEqual(adaConn.dmSync?.state, "off");
          assert.isFalse(adaConn.dmSync?.hasScopes);

          // Ada lacks DM scopes -> 409 SlackDmScopesMissing; Mary has no account -> 403 SlackAccountNeeded.
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackDmsStartPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {}),
            ),
            409,
            SlackDmScopesMissing,
          );
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackDmsStartPath(team.workspaceId),
              jsonRequest("POST", team.mary.token, {}),
            ),
            403,
            SlackAccountNeeded,
          );

          // Linus stops keeping copies, then restarts without another OAuth.
          const stopped = yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackDmsStopPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { removeCopies: false }),
            ),
            200,
            SlackConnection,
          );
          assert.strictEqual(stopped.dmSync?.state, "off");
          assert.isTrue(stopped.dmSync?.hasScopes);

          const restarted = yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackDmsStartPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, {}),
            ),
            200,
            SlackConnection,
          );
          assert.strictEqual(restarted.dmSync?.state, "active");

          // Non-admin cannot flip workspace policy; owner turning it off stops Linus's sync.
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackDmsPath(team.workspaceId),
              jsonRequest("PUT", team.linus.token, { allowed: false }),
            ),
            403,
            WorkspaceActionNotAllowed,
          );
          const turnedOff = yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackDmsPath(team.workspaceId),
              jsonRequest("PUT", team.ada.token, { allowed: false }),
            ),
            200,
            SlackConnection,
          );
          assert.isFalse(turnedOff.workspace?.dmSync?.allowed);

          const linusAfterOff = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.linus.token),
            }),
            200,
            SlackConnection,
          );
          assert.isFalse(linusAfterOff.workspace?.dmSync?.allowed);
          assert.isUndefined(linusAfterOff.workspace?.dmSync?.canChange);
          assert.strictEqual(linusAfterOff.dmSync?.state, "off");

          // While disabled, both start and personal OAuth with dms: true fail with 403 SlackDmSyncDisabled.
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackDmsStartPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, {}),
            ),
            403,
            SlackDmSyncDisabled,
          );
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackConnectPath(team.workspaceId),
              jsonRequest("POST", team.mary.token, {
                purpose: "own",
                desktopBuild: "development",
                dms: true,
              }),
            ),
            403,
            SlackDmSyncDisabled,
          );

          // POST /slack/account/disconnect accepts empty body (backwards compatible) and rejects invalid JSON.
          yield* expectJson(
            yield* team.fetchSlack(workspaceSlackAccountDisconnectPath(team.workspaceId), {
              method: "POST",
              headers: { ...bearer(team.linus.token), "content-type": "application/json" },
              body: JSON.stringify({ removeCopies: "yes" }),
            }),
            400,
            InvalidWorkspaceRequest,
          );
          const disconnected = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackAccountDisconnectPath(team.workspaceId), {
              method: "POST",
              headers: { ...bearer(team.linus.token), "content-type": "application/json" },
            }),
            200,
            SlackConnection,
          );
          assert.isNull(disconnected.account);
        }),
      ),
    timeout,
  );
});
