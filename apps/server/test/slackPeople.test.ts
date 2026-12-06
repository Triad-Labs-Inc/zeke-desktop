import { assert, describe, it } from "@effect/vitest";
import { allowSlackRematchForTests, endSlackPeopleReadPauseForTests } from "@zeke/db/testing";
import {
  CreatedInvite,
  InviteList,
  InvalidWorkspaceRequest,
  MemberNotFound,
  SlackConnection,
  SlackConnectFinished,
  slackEventsPath,
  SlackMatchTaken,
  SlackNotConnected,
  SlackOtherTeam,
  SlackPeoplePage,
  SlackPersonMatched,
  SlackPersonNotFound,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
  workspaceInvitePath,
  workspaceInvitesPath,
  workspaceSlackAccountDisconnectPath,
  workspaceSlackConnectPath,
  workspaceSlackPath,
  workspaceSlackPeoplePath,
  workspaceSlackPersonMatchPath,
  workspaceSlackRefreshPath,
} from "@zeke/shared";
import { Effect } from "effect";
import { type FakeSlackUser, signedEventRequest, slackEvents } from "./fakeSlack.ts";
import {
  connectUntilCode,
  connectWorkspace,
  finish,
  type SlackTeam,
  slackChangedFor,
  startConnectAnswer,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, expectJson, jsonHeaders, jsonRequest, onDatabase, timeout } from "./testRoutes.ts";

/**
 * The Slack bridge's second layer against the local Postgres and the local
 * stand-in for Slack: connecting and disconnecting one's own Slack
 * account, reading Slack's people (pages, a cut, Slack's rate limit, the
 * sweep going on), matching them by email and by hand, the People tab's
 * routes and who may use them, Slack's people events, and the logs.
 * People and emails are invented.
 */

const getConnection = (team: SlackTeam, session: TestSession) =>
  team
    .fetchSlack(workspaceSlackPath(team.workspaceId), { headers: bearer(session.token) })
    .pipe(Effect.flatMap((response) => expectJson(response, 200, SlackConnection)));

const peopleOf = (
  team: SlackTeam,
  session: TestSession,
  query = "",
  cursor?: string,
  limit?: string,
) => {
  const search = new URLSearchParams({ query });
  if (cursor !== undefined) search.set("cursor", cursor);
  if (limit !== undefined) search.set("limit", limit);
  return team.fetchSlack(`${workspaceSlackPeoplePath(team.workspaceId)}?${search.toString()}`, {
    headers: bearer(session.token),
  });
};

const allPeople = (team: SlackTeam, session: TestSession) =>
  Effect.gen(function* () {
    const names: Array<string> = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const answer = yield* expectJson(
        yield* peopleOf(team, session, "", cursor),
        200,
        SlackPeoplePage,
      );
      names.push(...answer.people.map((person) => person.name));
      if (answer.nextCursor === null) break;
      cursor = answer.nextCursor;
    }
    return names;
  });

/** An owner's or admin's choice: a member's id, or `null` for "Not in Zeke". */
const match = (team: SlackTeam, session: TestSession, personId: string, userId: string | null) =>
  matchWith(
    team,
    session,
    personId,
    userId === null ? { kind: "notInZeke" } : { kind: "member", userId },
  );

const matchWith = (team: SlackTeam, session: TestSession, personId: string, body: unknown) =>
  team.fetchSlack(
    workspaceSlackPersonMatchPath(team.workspaceId, personId),
    jsonRequest("PUT", session.token, body),
  );

/** Slack's people of the test team: the team's members, an app, a partner, someone gone. */
const directory = (team: SlackTeam): ReadonlyArray<FakeSlackUser> => [
  {
    id: team.slack.people.ada.id,
    teamId: team.slack.teams.test.id,
    realName: "Ada Example",
    email: team.ada.user.email,
  },
  {
    id: team.slack.people.linus.id,
    teamId: team.slack.teams.test.id,
    realName: "Linus Example",
    displayName: "linus",
    // Slack and Zeke may write an email in different cases.
    email: team.linus.user.email.toUpperCase(),
  },
  // The guest's access has no end, so the email matches.
  {
    id: "U0000MAR01",
    teamId: team.slack.teams.test.id,
    realName: "Mary Example",
    email: team.mary.user.email,
  },
  // Outside the workspace: never matched.
  {
    id: "U0000EVE01",
    teamId: team.slack.teams.test.id,
    realName: "Eve Example",
    email: team.eve.user.email,
  },
  {
    id: "U0000NOM01",
    teamId: team.slack.teams.test.id,
    realName: "Nomail Example",
  },
  {
    id: "U0000APP01",
    teamId: team.slack.teams.test.id,
    realName: "Alerts Example",
    isBot: true,
    botId: "B0000APP01",
    appId: "A0000APP01",
    email: team.grace.user.email,
  },
  {
    id: "U0000PAR01",
    teamId: team.slack.teams.partner.id,
    realName: "Partner Example",
    email: team.grace.user.email,
    sharedWith: team.slack.teams.test.id,
  },
  {
    id: "U0000GON01",
    teamId: team.slack.teams.test.id,
    realName: "Gone Example",
    deleted: true,
  },
];

const fillDirectory = (team: SlackTeam) => {
  for (const user of directory(team)) {
    team.slack.addUser(user);
  }
};

describe("one's own Slack account", () => {
  it.live(
    "connects for any member or guest once the workspace is, with its team only, one account per member",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const early = yield* team.fetchSlack(
            workspaceSlackConnectPath(team.workspaceId),
            jsonRequest("POST", team.linus.token, { purpose: "own", desktopBuild: "installed" }),
          );
          yield* expectJson(early, 409, SlackNotConnected);

          yield* connectWorkspace(team, team.ada);
          const started = yield* startConnectAnswer(team, team.linus, "own");
          assert.strictEqual(started.team, team.slack.teams.test.id);

          const otherTeam = yield* connectUntilCode(
            team,
            team.linus,
            team.slack.people.grace,
            undefined,
            {
              purpose: "own",
            },
          );
          yield* expectJson(
            yield* finish(team, team.linus, otherTeam.finishCode),
            409,
            SlackOtherTeam,
          );

          // Ada's Slack account is Ada's here.
          const adas = yield* connectUntilCode(team, team.linus, team.slack.people.ada, undefined, {
            purpose: "own",
          });
          yield* expectJson(
            yield* finish(team, team.linus, adas.finishCode),
            403,
            WorkspaceActionNotAllowed,
          );

          const linus = yield* connectUntilCode(
            team,
            team.linus,
            team.slack.people.linus,
            undefined,
            {
              purpose: "own",
            },
          );
          const told = slackChangedFor(team).length;
          const finished = yield* expectJson(
            yield* finish(team, team.linus, linus.finishCode),
            200,
            SlackConnectFinished,
          );
          assert.strictEqual(finished.connection.account?.status, "connected");
          // An own account reads no people, only its channels: a notice for
          // the finish, and one for the channels' read.
          assert.strictEqual(slackChangedFor(team).length, told + 2);

          const mary = yield* connectUntilCode(
            team,
            team.mary,
            { id: "U0000MAR01", teamId: team.slack.teams.test.id },
            undefined,
            { purpose: "own" },
          );
          const marys = yield* expectJson(
            yield* finish(team, team.mary, mary.finishCode),
            200,
            SlackConnectFinished,
          );
          assert.strictEqual(marys.connection.account?.status, "connected");
        }),
      ),
    timeout,
  );

  it.live(
    "disconnects one's own account, revokes it at Slack, and shows a token Slack ended until connected again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectWorkspace(team, team.ada);
          const linus = yield* connectUntilCode(
            team,
            team.linus,
            team.slack.people.linus,
            undefined,
            {
              purpose: "own",
            },
          );
          yield* expectJson(
            yield* finish(team, team.linus, linus.finishCode),
            200,
            SlackConnectFinished,
          );
          assert.strictEqual(team.slack.liveTokens().length, 2);

          const outside = yield* team.fetchSlack(
            workspaceSlackAccountDisconnectPath(team.workspaceId),
            { method: "POST", headers: jsonHeaders(team.eve.token) },
          );
          yield* expectJson(outside, 404, WorkspaceNotFound);
          const noJson = yield* team.fetchSlack(
            workspaceSlackAccountDisconnectPath(team.workspaceId),
            { method: "POST", headers: bearer(team.linus.token) },
          );
          assert.strictEqual(noJson.status, 400);

          const told = slackChangedFor(team).length;
          const after = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackAccountDisconnectPath(team.workspaceId), {
              method: "POST",
              headers: jsonHeaders(team.linus.token),
            }),
            200,
            SlackConnection,
          );
          assert.isNull(after.account);
          assert.strictEqual(after.workspace?.status, "connected");
          assert.strictEqual(team.slack.liveTokens().length, 1);
          assert.strictEqual(slackChangedFor(team).length, told + 1);

          // Ada removes the app's access in Slack: her account shows it, and
          // since hers was the last connected one, the workspace is
          // disconnected by Slack too, until an owner or admin connects it.
          yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest(
              slackEvents.tokensRevoked(team.slack.teams.test.id, [team.slack.people.ada.id]),
            ),
          );
          const ended = yield* getConnection(team, team.ada);
          assert.strictEqual(ended.account?.status, "revoked");
          assert.strictEqual(ended.workspace?.status, "disconnected");
          assert.strictEqual(ended.workspace?.disconnectedBy, "slack");
          const again = yield* connectUntilCode(team, team.ada, team.slack.people.ada);
          const reconnected = yield* expectJson(
            yield* finish(team, team.ada, again.finishCode),
            200,
            SlackConnectFinished,
          );
          assert.strictEqual(reconnected.connection.account?.status, "connected");
          assert.strictEqual(reconnected.connection.workspace?.status, "connected");
        }),
      ),
    timeout,
  );
});

describe("reading Slack's people", () => {
  it.live(
    "reads every page after the connect, matches by email, and shows the People tab",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            fillDirectory(team);
            yield* connectWorkspace(team, team.ada);
            // Eight people in pages of three; the partner's company once, and
            // the workspace's own picture once (`slackTeamIcon.ts`).
            assert.deepStrictEqual(
              team.slack.calls.filter((call) => call === "users.list").length,
              3,
            );
            assert.deepStrictEqual(
              team.slack.calls.filter((call) => call === "team.info").length,
              2,
            );

            const page = yield* expectJson(yield* peopleOf(team, team.linus), 200, SlackPeoplePage);
            const byName = new Map(page.people.map((person) => [person.name, person]));
            assert.deepStrictEqual(
              page.people.map((person) => person.name),
              [
                "Ada Example",
                "Alerts Example",
                "Eve Example",
                "linus",
                "Mary Example",
                "Nomail Example",
                "Partner Example",
              ],
            );
            // Ada connected the workspace with her own Slack account.
            assert.deepStrictEqual(byName.get("Ada Example")?.match, {
              userId: team.ada.user.id,
              name: "Ada",
              how: "account",
            });
            assert.deepStrictEqual(byName.get("linus")?.match, {
              userId: team.linus.user.id,
              name: "Linus",
              how: "email",
            });
            assert.strictEqual(byName.get("Mary Example")?.match?.userId, team.mary.user.id);
            assert.isNull(byName.get("Eve Example")?.match);
            assert.isNull(byName.get("Alerts Example")?.match);
            assert.strictEqual(byName.get("Alerts Example")?.kind, "app");
            assert.isNull(byName.get("Partner Example")?.match);
            assert.isTrue(byName.get("Partner Example")?.external);
            assert.strictEqual(
              byName.get("Partner Example")?.company,
              team.slack.teams.partner.name,
            );
            assert.sameMembers(
              [...page.matchedUserIds],
              [team.ada.user.id, team.linus.user.id, team.mary.user.id],
            );
            // No email and no Slack id in any answer.
            const raw = JSON.stringify(page);
            assert.notInclude(raw, team.linus.user.email);
            assert.notInclude(raw, team.linus.user.email.toUpperCase());
            assert.notInclude(raw, team.slack.people.linus.id);

            const connection = yield* getConnection(team, team.linus);
            assert.strictEqual(connection.people?.count, 7);
            assert.isTrue(connection.people?.ownPersonFound);
            assert.isNotNull(connection.people?.readAt);
            const graces = yield* getConnection(team, team.grace);
            assert.isFalse(graces.people?.ownPersonFound);
            // A guest sees whether they were found, not the people.
            const marys = yield* getConnection(team, team.mary);
            assert.isNull(marys.people?.count);
            assert.isTrue(marys.people?.ownPersonFound);
          }),
        undefined,
        { pageSize: 3 },
      ),
    timeout,
  );

  it.live(
    "goes on after a cut and after Slack's rate limit, from the page it reached, in the sweep",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            fillDirectory(team);
            const calls = () => team.slack.calls.filter((call) => call === "users.list").length;
            // The first page fails, as an outage would cut the read: it stays due.
            team.slack.failNext("users.list");
            yield* connectWorkspace(team, team.ada);
            const pages = calls();
            assert.strictEqual(pages, 1);
            assert.deepStrictEqual(yield* allPeople(team, team.linus), []);

            // The sweep goes on; Slack limits the second page for a minute.
            team.slack.rateLimitCall("users.list", pages + 2, 60);
            const changed = yield* team.slackService.sweep;
            assert.deepStrictEqual(changed, []);
            assert.strictEqual(calls(), pages + 2);
            assert.deepStrictEqual(yield* allPeople(team, team.linus), [
              "Ada Example",
              "linus",
              "Mary Example",
            ]);
            // Paused: the next sweep leaves it alone.
            yield* team.slackService.sweep;
            assert.strictEqual(calls(), pages + 2);

            yield* onDatabase(team.database, endSlackPeopleReadPauseForTests(team.workspaceId));
            const resumed = yield* team.slackService.sweep;
            assert.deepStrictEqual(resumed, [
              { workspaceId: team.workspaceId, linksChanged: false },
            ]);
            // It went on from the second page, not from the first.
            assert.strictEqual(calls(), pages + 2 + 2);
            assert.strictEqual((yield* allPeople(team, team.linus)).length, 7);
          }),
        undefined,
        { pageSize: 3 },
      ),
    timeout,
  );

  it.live("tries the next connected account when Slack ended a token", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        fillDirectory(team);
        yield* connectWorkspace(team, team.ada);
        const linus = yield* connectUntilCode(
          team,
          team.linus,
          team.slack.people.linus,
          undefined,
          {
            purpose: "own",
          },
        );
        yield* expectJson(
          yield* finish(team, team.linus, linus.finishCode),
          200,
          SlackConnectFinished,
        );
        team.slack.revokePerson(team.slack.people.ada.id);
        team.slack.addUser({
          id: "U0000NEW01",
          teamId: team.slack.teams.test.id,
          realName: "Newcomer Example",
        });
        yield* expectJson(
          yield* team.fetchSlack(workspaceSlackRefreshPath(team.workspaceId), {
            method: "POST",
            headers: jsonHeaders(team.grace.token),
          }),
          200,
          SlackConnection,
        );
        assert.include(yield* allPeople(team, team.linus), "Newcomer Example");
        assert.strictEqual((yield* getConnection(team, team.ada)).account?.status, "revoked");
      }),
    ),
  );
});

describe("emails Slack does not mark confirmed", () => {
  it.live("a users.list page without the flag matches no one by email, and keeps what it had", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const grace: FakeSlackUser = {
          id: "U0000GRC01",
          teamId: team.slack.teams.test.id,
          realName: "Grace Example",
          email: team.grace.user.email,
          emailConfirmed: null,
        };
        team.slack.addUser(grace);
        yield* connectWorkspace(team, team.ada);
        const refresh = () =>
          team.fetchSlack(workspaceSlackRefreshPath(team.workspaceId), {
            method: "POST",
            headers: jsonHeaders(team.grace.token),
          });
        const graceFound = () =>
          getConnection(team, team.grace).pipe(
            Effect.map((connection) => connection.people?.ownPersonFound),
          );
        assert.isFalse(yield* graceFound());

        // Confirmed: the email matches.
        team.slack.addUser({ ...grace, emailConfirmed: true });
        yield* expectJson(yield* refresh(), 200, SlackConnection);
        assert.isTrue(yield* graceFound());

        // Without the flag again, even with another address: nothing told, the match stays.
        team.slack.addUser({ ...grace, email: "grace@elsewhere.invalid" });
        yield* expectJson(yield* refresh(), 200, SlackConnection);
        assert.isTrue(yield* graceFound());

        // Marked unconfirmed: the email goes and so does its match.
        team.slack.addUser({ ...grace, emailConfirmed: false });
        yield* expectJson(yield* refresh(), 200, SlackConnection);
        assert.isFalse(yield* graceFound());
      }),
    ),
  );

  it.live("an event without the flag matches no one by email, and keeps what it had", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        yield* connectWorkspace(team, team.ada);
        const grace: FakeSlackUser = {
          id: "U0000GRC01",
          teamId: team.slack.teams.test.id,
          realName: "Grace Example",
          email: team.grace.user.email,
          emailConfirmed: null,
        };
        const send = (user: FakeSlackUser) =>
          Effect.gen(function* () {
            const answer = yield* team.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(slackEvents.userChange(team.slack.teams.test.id, user)),
            );
            assert.strictEqual(answer.status, 200);
            return (yield* getConnection(team, team.grace)).people?.ownPersonFound;
          });
        // An event's object says its email (the events path reads it as seen), but not confirmed.
        assert.isFalse(yield* send(grace));
        assert.isTrue(yield* send({ ...grace, emailConfirmed: true }));
        assert.isTrue(yield* send({ ...grace, email: "grace@elsewhere.invalid" }));
        const { email: _email, ...noEmail } = grace;
        assert.isTrue(yield* send({ ...noEmail, emailConfirmed: true }));
        assert.isFalse(yield* send({ ...grace, emailConfirmed: false }));
      }),
    ),
  );
});

describe("the accounts a read calls Slack with", () => {
  it.live("are asked again before each page: one disconnected meanwhile is not used again", () =>
    withSlackTeam(
      (team) =>
        Effect.gen(function* () {
          fillDirectory(team);
          yield* connectWorkspace(team, team.ada);
          const linus = yield* connectUntilCode(
            team,
            team.linus,
            team.slack.people.linus,
            undefined,
            { purpose: "own" },
          );
          yield* expectJson(
            yield* finish(team, team.linus, linus.finishCode),
            200,
            SlackConnectFinished,
          );
          const pagesBefore = team.slack.listCallers.length;
          // Ada disconnects her own account once the refresh's first page is answered.
          team.slack.afterCall("users.list", pagesBefore + 1, () =>
            Effect.runPromise(
              team.fetchSlack(workspaceSlackAccountDisconnectPath(team.workspaceId), {
                method: "POST",
                headers: jsonHeaders(team.ada.token),
              }),
            ),
          );
          yield* expectJson(
            yield* team.fetchSlack(workspaceSlackRefreshPath(team.workspaceId), {
              method: "POST",
              headers: jsonHeaders(team.grace.token),
            }),
            200,
            SlackConnection,
          );
          const callers = team.slack.listCallers.slice(pagesBefore);
          assert.isAbove(callers.length, 1);
          assert.strictEqual(callers[0], team.slack.people.ada.id);
          for (const caller of callers.slice(1)) {
            assert.strictEqual(caller, team.slack.people.linus.id);
          }
        }),
      undefined,
      { pageSize: 3 },
    ),
  );
});

describe("matching by hand and the People tab's routes", () => {
  it.live(
    "lets owners and admins match and unmatch, which a refresh keeps, and refuses everyone else",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          fillDirectory(team);
          yield* connectWorkspace(team, team.ada);
          const page = yield* expectJson(yield* peopleOf(team, team.grace), 200, SlackPeoplePage);
          const id = (name: string) => page.people.find((person) => person.name === name)?.id ?? "";

          yield* expectJson(
            yield* match(team, team.linus, id("Nomail Example"), team.grace.user.id),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* match(team, team.eve, id("Nomail Example"), team.grace.user.id),
            404,
            WorkspaceNotFound,
          );
          yield* expectJson(yield* peopleOf(team, team.mary), 403, WorkspaceActionNotAllowed);
          yield* expectJson(yield* peopleOf(team, team.eve), 404, WorkspaceNotFound);
          const noJson = yield* team.fetchSlack(
            workspaceSlackPersonMatchPath(team.workspaceId, id("Nomail Example")),
            {
              method: "PUT",
              headers: bearer(team.grace.token),
              body: JSON.stringify({ kind: "notInZeke" }),
            },
          );
          assert.strictEqual(noJson.status, 400);

          const told = slackChangedFor(team).length;
          const matched = yield* expectJson(
            yield* match(team, team.grace, id("Nomail Example"), team.grace.user.id),
            200,
            SlackPersonMatched,
          );
          assert.deepStrictEqual(matched.person.match, {
            userId: team.grace.user.id,
            name: "Grace",
            how: "admin",
          });
          // Who is matched after the choice, as a page says it.
          assert.includeMembers(
            [...(matched.matchedUserIds ?? [])],
            [team.grace.user.id, team.linus.user.id],
          );
          assert.strictEqual(slackChangedFor(team).length, told + 1);
          yield* expectJson(
            yield* match(team, team.grace, id("Eve Example"), team.grace.user.id),
            409,
            SlackMatchTaken,
          );
          yield* expectJson(
            yield* match(team, team.grace, id("Eve Example"), team.eve.user.id),
            404,
            MemberNotFound,
          );
          yield* expectJson(
            yield* match(team, team.grace, id("Alerts Example"), team.eve.user.id),
            404,
            SlackPersonNotFound,
          );
          yield* expectJson(
            yield* match(team, team.grace, id("Partner Example"), team.eve.user.id),
            404,
            SlackPersonNotFound,
          );
          const unmatched = yield* expectJson(
            yield* match(team, team.ada, id("linus"), null),
            200,
            SlackPersonMatched,
          );
          assert.isNull(unmatched.person.match);
          assert.include(unmatched.matchedUserIds ?? [], team.grace.user.id);
          assert.notInclude(unmatched.matchedUserIds ?? [], team.linus.user.id);

          // A refresh reads everyone again and keeps both hands' choices.
          yield* expectJson(
            yield* team.fetchSlack(workspaceSlackRefreshPath(team.workspaceId), {
              method: "POST",
              headers: jsonHeaders(team.linus.token),
            }),
            403,
            WorkspaceActionNotAllowed,
          );
          const before = team.slack.calls.filter((call) => call === "users.list").length;
          yield* expectJson(
            yield* team.fetchSlack(workspaceSlackRefreshPath(team.workspaceId), {
              method: "POST",
              headers: jsonHeaders(team.grace.token),
            }),
            200,
            SlackConnection,
          );
          assert.isAbove(team.slack.calls.filter((call) => call === "users.list").length, before);
          const after = yield* expectJson(yield* peopleOf(team, team.grace), 200, SlackPeoplePage);
          const byName = new Map(after.people.map((person) => [person.name, person]));
          assert.strictEqual(byName.get("Nomail Example")?.match?.how, "admin");
          assert.isNull(byName.get("linus")?.match);
        }),
      ),
    timeout,
  );

  it.live("pages and searches the people, and refuses a cursor or a search it does not take", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        for (let index = 0; index < 60; index += 1) {
          team.slack.addUser({
            id: `U0000P${String(index).padStart(4, "0")}`,
            teamId: team.slack.teams.test.id,
            realName: `Person ${String(index).padStart(2, "0")} Example`,
          });
        }
        yield* connectWorkspace(team, team.ada);
        const first = yield* expectJson(yield* peopleOf(team, team.linus), 200, SlackPeoplePage);
        assert.strictEqual(first.people.length, 50);
        assert.isNotNull(first.nextCursor);
        const second = yield* expectJson(
          yield* peopleOf(team, team.linus, "", first.nextCursor ?? ""),
          200,
          SlackPeoplePage,
        );
        assert.strictEqual(second.people.length, 10);
        assert.isNull(second.nextCursor);
        assert.strictEqual(second.people[0]?.name, "Person 50 Example");

        const search = yield* expectJson(
          yield* peopleOf(team, team.linus, "son 5"),
          200,
          SlackPeoplePage,
        );
        assert.strictEqual(search.people.length, 10);

        yield* expectJson(
          yield* peopleOf(team, team.linus, "", "not+a+cursor"),
          400,
          InvalidWorkspaceRequest,
        );
        yield* expectJson(
          yield* peopleOf(team, team.linus, "", btoa("[1]")),
          400,
          InvalidWorkspaceRequest,
        );
        yield* expectJson(
          yield* peopleOf(team, team.linus, "x".repeat(101)),
          400,
          InvalidWorkspaceRequest,
        );

        // A reload of the rows shown asks for more than a page at once.
        const reload = yield* expectJson(
          yield* peopleOf(team, team.linus, "", undefined, "55"),
          200,
          SlackPeoplePage,
        );
        assert.strictEqual(reload.people.length, 55);
        assert.isNotNull(reload.nextCursor);
        for (const limit of ["0", "501", "-1", "1e2", "ten"]) {
          yield* expectJson(
            yield* peopleOf(team, team.linus, "", undefined, limit),
            400,
            InvalidWorkspaceRequest,
          );
        }
      }),
    ),
  );
});

/** The names a page lists, in its order. */
const namesOf = (page: SlackPeoplePage) => page.people.map((person) => person.name);

describe("the Members and Apps tabs' routes", () => {
  it.live(
    "lists a tab's people with the Members filter and counts, keeps the answer of an app before tabs, and marks a person invited",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          fillDirectory(team);
          team.slack.addUser({
            id: "U0000GUS01",
            teamId: team.slack.teams.test.id,
            realName: "Gus Example",
            guest: "single",
          });
          team.slack.addUser({
            id: "U0000GUM01",
            teamId: team.slack.teams.test.id,
            realName: "Gum Example",
            guest: "multi",
          });
          team.slack.addUser({
            id: "U0000INV01",
            teamId: team.slack.teams.test.id,
            realName: "Ivy Example",
            invitedUser: true,
          });
          yield* connectWorkspace(team, team.ada);
          yield* onDatabase(team.database, allowSlackRematchForTests(team.workspaceId));
          const tabOf = (search: Record<string, string>) =>
            team.fetchSlack(
              `${workspaceSlackPeoplePath(team.workspaceId)}?${new URLSearchParams(search).toString()}`,
              { headers: bearer(team.grace.token) },
            );

          // No tab: everyone, and the answer as it was before tabs.
          const everyone = yield* expectJson(yield* tabOf({}), 200, SlackPeoplePage);
          assert.includeMembers(namesOf(everyone), [
            "Alerts Example",
            "Partner Example",
            "Gus Example",
          ]);
          assert.isFalse("tab" in everyone);
          assert.isFalse("counts" in everyone);

          const members = yield* expectJson(yield* tabOf({ tab: "members" }), 200, SlackPeoplePage);
          assert.strictEqual(members.tab, "members");
          // Full members and Slack guests (single- and multi-channel); no app,
          // no partner, no unjoined invitee, no one deactivated.
          assert.deepStrictEqual(namesOf(members), [
            "Ada Example",
            "Eve Example",
            "Gum Example",
            "Gus Example",
            "linus",
            "Mary Example",
            "Nomail Example",
          ]);
          const memberByName = new Map(members.people.map((person) => [person.name, person]));
          assert.isTrue(memberByName.get("Gus Example")?.isGuest);
          assert.isTrue(memberByName.get("Gum Example")?.isGuest);
          assert.isFalse(memberByName.get("Ada Example")?.isGuest);
          // Ada and Linus by email; Mary, a Zeke guest, by email too.
          assert.deepStrictEqual(members.counts, {
            all: 7,
            inZeke: 3,
            invited: 0,
            notInZeke: 4,
          });
          const apps = yield* expectJson(yield* tabOf({ tab: "apps" }), 200, SlackPeoplePage);
          assert.deepStrictEqual(namesOf(apps), ["Alerts Example"]);
          assert.isUndefined(apps.counts);
          const connection = yield* getConnection(team, team.grace);
          assert.strictEqual(connection.people?.members, 7);
          assert.strictEqual(connection.people?.apps, 1);

          // Invite to Zeke from Nomail's row: Invited, and the apps are told.
          const nomail = members.people.find((person) => person.name === "Nomail Example");
          const told = slackChangedFor(team).length;
          const made = yield* expectJson(
            yield* team.fetchSlack(
              workspaceInvitesPath(team.workspaceId),
              jsonRequest("POST", team.grace.token, { role: "member", slackPersonId: nomail?.id }),
            ),
            200,
            CreatedInvite,
          );
          // Made for one person, so it works once.
          assert.isTrue(made.forSlackPerson);
          assert.strictEqual(slackChangedFor(team).length, told + 1);
          const invited = yield* expectJson(
            yield* tabOf({ tab: "members", filter: "invited" }),
            200,
            SlackPeoplePage,
          );
          assert.deepStrictEqual(namesOf(invited), ["Nomail Example"]);
          assert.isTrue(invited.people[0]?.invited);
          assert.deepStrictEqual(invited.counts, {
            all: 7,
            inZeke: 3,
            invited: 1,
            notInZeke: 3,
          });
          assert.deepStrictEqual(
            namesOf(
              yield* expectJson(
                yield* tabOf({ tab: "members", filter: "notInZeke" }),
                200,
                SlackPeoplePage,
              ),
            ),
            ["Eve Example", "Gum Example", "Gus Example"],
          );
          // A link for someone off the roster (another company's) or unknown
          // is refused with one answer, and nothing is made or told.
          const partner = everyone.people.find((person) => person.name === "Partner Example");
          for (const slackPersonId of [partner?.id ?? "", crypto.randomUUID()]) {
            yield* expectJson(
              yield* team.fetchSlack(
                workspaceInvitesPath(team.workspaceId),
                jsonRequest("POST", team.grace.token, { role: "member", slackPersonId }),
              ),
              404,
              SlackPersonNotFound,
            );
          }
          assert.strictEqual(slackChangedFor(team).length, told + 1);
          // Revoking the link tells the apps too: Nomail is no longer Invited.
          const live = yield* expectJson(
            yield* team.fetchSlack(workspaceInvitesPath(team.workspaceId), {
              headers: bearer(team.grace.token),
            }),
            200,
            InviteList,
          );
          const forNomail = live.invites.find((invite) => invite.forSlackPerson === true);
          assert.isDefined(forNomail);
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceInvitePath(team.workspaceId, forNomail?.id ?? ""),
              jsonRequest("DELETE", team.grace.token, {}),
            ),
            200,
            InviteList,
          );
          assert.strictEqual(slackChangedFor(team).length, told + 2);
          // A link made for no one tells nothing.
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceInvitesPath(team.workspaceId),
              jsonRequest("POST", team.grace.token, { role: "member" }),
            ),
            200,
            CreatedInvite,
          );
          assert.strictEqual(slackChangedFor(team).length, told + 2);

          // Search stays within the tab.
          assert.deepStrictEqual(
            namesOf(
              yield* expectJson(
                yield* tabOf({ tab: "apps", query: "example" }),
                200,
                SlackPeoplePage,
              ),
            ),
            ["Alerts Example"],
          );
          // A tab or filter it does not know, or a filter off the Members tab.
          for (const search of [
            { tab: "people" },
            { tab: "members", filter: "everyone" },
            { tab: "apps", filter: "inZeke" },
            { filter: "all" },
          ]) {
            yield* expectJson(yield* tabOf(search), 400, InvalidWorkspaceRequest);
          }
          yield* expectJson(
            yield* team.fetchSlack(`${workspaceSlackPeoplePath(team.workspaceId)}?tab=members`, {
              headers: bearer(team.mary.token),
            }),
            403,
            WorkspaceActionNotAllowed,
          );
        }),
      ),
    timeout,
  );
});

describe("an admin's choice through the route", () => {
  it.live(
    "tells nobody of a choice that changes nothing, undoes one with Match automatically, and refuses a bad body",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          fillDirectory(team);
          yield* connectWorkspace(team, team.ada);
          const page = yield* expectJson(yield* peopleOf(team, team.grace), 200, SlackPeoplePage);
          const linusId = page.people.find((person) => person.name === "linus")?.id ?? "";
          const told = () => slackChangedFor(team).length;

          // Linus is matched by email: choosing him again keeps "email" and tells nobody.
          const before = told();
          const same = yield* expectJson(
            yield* match(team, team.grace, linusId, team.linus.user.id),
            200,
            SlackPersonMatched,
          );
          assert.strictEqual(same.person.match?.how, "email");
          assert.isFalse(same.person.pinned);
          assert.strictEqual(told(), before);

          const pinned = yield* expectJson(
            yield* match(team, team.grace, linusId, null),
            200,
            SlackPersonMatched,
          );
          assert.isTrue(pinned.person.pinned);
          assert.strictEqual(told(), before + 1);
          const automatic = yield* expectJson(
            yield* matchWith(team, team.grace, linusId, { kind: "automatic" }),
            200,
            SlackPersonMatched,
          );
          assert.isFalse(automatic.person.pinned);
          assert.strictEqual(automatic.person.match?.how, "email");
          assert.strictEqual(told(), before + 2);

          for (const body of [
            { userId: null },
            { kind: "member" },
            { kind: "member", userId: "" },
            { kind: "member", userId: "user\u0000id" },
            { kind: "somebody" },
          ]) {
            yield* expectJson(
              yield* matchWith(team, team.grace, linusId, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
          yield* expectJson(
            yield* peopleOf(team, team.grace, "", btoa(JSON.stringify(["a\u0000", linusId]))),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* peopleOf(team, team.grace, "", btoa(JSON.stringify(["a", "not-a-uuid"]))),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );
});

describe("the callback page of one's own account", () => {
  it.live(
    "says it connects the reader's own Slack account, with the workspace's name escaped",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectWorkspace(team, team.ada);
          yield* team.fetchSlack(
            `/api/workspaces/${team.workspaceId}`,
            jsonRequest("PATCH", team.ada.token, { name: `<b>Acme</b> & "Co"` }),
          );
          const { html } = yield* connectUntilCode(
            team,
            team.linus,
            team.slack.people.linus,
            undefined,
            { purpose: "own" },
          );
          assert.include(html, "This connects your own Slack account to your Zeke account");
          assert.notInclude(html, "This connects the Zeke workspace");
          assert.include(html, "&lt;b&gt;Acme&lt;/b&gt; &amp; &quot;Co&quot;");
          assert.notInclude(html, "<b>Acme</b>");
        }),
      ),
  );
});

/** Each person's match on a page, by name. */
const matchesByName = (page: SlackPeoplePage) =>
  new Map(page.people.map((person) => [person.name, person.match]));

describe("connecting one's own Slack account matches its person", () => {
  it.live(
    "on the finish, over the member's email match elsewhere, unless an admin said otherwise",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          fillDirectory(team);
          // Linus's work account in Slack has another email than his Zeke one.
          const work = { id: "U0000LIN02", teamId: team.slack.teams.test.id };
          team.slack.addUser({
            id: work.id,
            teamId: work.teamId,
            realName: "Linus Work",
            email: "linus-work@test.invalid",
          });
          yield* connectWorkspace(team, team.ada);
          const first = yield* expectJson(yield* peopleOf(team, team.grace), 200, SlackPeoplePage);
          const id = (name: string) =>
            first.people.find((person) => person.name === name)?.id ?? "";
          assert.strictEqual(matchesByName(first).get("linus")?.how, "email");
          assert.isNull(matchesByName(first).get("Linus Work"));

          const told = slackChangedFor(team).length;
          const { finishCode } = yield* connectUntilCode(team, team.linus, work, undefined, {
            purpose: "own",
          });
          const finished = yield* expectJson(
            yield* finish(team, team.linus, finishCode),
            200,
            SlackConnectFinished,
          );
          assert.isTrue(finished.connection.people?.ownPersonFound);
          assert.isAbove(slackChangedFor(team).length, told);
          const matched = matchesByName(
            yield* expectJson(yield* peopleOf(team, team.grace), 200, SlackPeoplePage),
          );
          assert.deepStrictEqual(matched.get("Linus Work"), {
            userId: team.linus.user.id,
            name: "Linus",
            how: "account",
          });
          assert.isNull(matched.get("linus"));

          // Grace says the work account is not in Zeke; connecting it again
          // leaves that, and Linus's email matches him again.
          yield* expectJson(
            yield* match(team, team.grace, id("Linus Work"), null),
            200,
            SlackPersonMatched,
          );
          yield* expectJson(
            yield* team.fetchSlack(workspaceSlackAccountDisconnectPath(team.workspaceId), {
              method: "POST",
              headers: jsonHeaders(team.linus.token),
            }),
            200,
            SlackConnection,
          );
          const again = yield* connectUntilCode(team, team.linus, work, undefined, {
            purpose: "own",
          });
          yield* expectJson(
            yield* finish(team, team.linus, again.finishCode),
            200,
            SlackConnectFinished,
          );
          // The email match comes back at the tab's next rematch, a minute on.
          yield* onDatabase(team.database, allowSlackRematchForTests(team.workspaceId));
          const kept = matchesByName(
            yield* expectJson(yield* peopleOf(team, team.grace), 200, SlackPeoplePage),
          );
          assert.isNull(kept.get("Linus Work"));
          assert.strictEqual(kept.get("linus")?.how, "email");
          assert.strictEqual(kept.get("linus")?.userId, team.linus.user.id);
        }),
      ),
    timeout,
  );
});

describe("Slack's people events", () => {
  it.live(
    "a new person and a changed email reach the tab and tell the room; a repeat does not",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectWorkspace(team, team.ada);
          const told = slackChangedFor(team).length;
          const grace: FakeSlackUser = {
            id: "U0000GRC01",
            teamId: team.slack.teams.test.id,
            realName: "Grace Example",
            email: team.grace.user.email,
          };
          const joined = yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest(slackEvents.teamJoin(team.slack.teams.test.id, grace)),
          );
          assert.strictEqual(joined.status, 200);
          assert.strictEqual(slackChangedFor(team).length, told + 1);
          assert.isTrue((yield* getConnection(team, team.grace)).people?.ownPersonFound);

          yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest(slackEvents.userChange(team.slack.teams.test.id, grace)),
          );
          assert.strictEqual(slackChangedFor(team).length, told + 1);

          yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest(
              slackEvents.userChange(team.slack.teams.test.id, {
                ...grace,
                email: "grace@elsewhere.invalid",
              }),
            ),
          );
          assert.strictEqual(slackChangedFor(team).length, told + 2);
          assert.isFalse((yield* getConnection(team, team.grace)).people?.ownPersonFound);

          // Another team's event changes nothing here.
          yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest(slackEvents.teamJoin(team.slack.teams.other.id, grace)),
          );
          assert.strictEqual(slackChangedFor(team).length, told + 2);
        }),
      ),
  );
});

describe("the logs of the people and own accounts", () => {
  it.live("hold no name, email, Slack id, Zeke id or token", () =>
    withSlackTeam(
      (team) =>
        Effect.gen(function* () {
          fillDirectory(team);
          team.slack.rateLimitCall("users.list", 2, 120);
          yield* connectWorkspace(team, team.ada);
          team.slack.failNext("users.list");
          yield* onDatabase(team.database, endSlackPeopleReadPauseForTests(team.workspaceId));
          yield* team.slackService.sweep;
          const linus = yield* connectUntilCode(
            team,
            team.linus,
            team.slack.people.linus,
            undefined,
            {
              purpose: "own",
            },
          );
          yield* finish(team, team.linus, linus.finishCode);
          yield* team.fetchSlack(workspaceSlackAccountDisconnectPath(team.workspaceId), {
            method: "POST",
            headers: jsonHeaders(team.linus.token),
          });
          yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest(
              slackEvents.userChange(team.slack.teams.test.id, {
                id: "U0000NEW01",
                teamId: team.slack.teams.test.id,
                realName: "Newcomer Example",
                email: "newcomer@test.invalid",
              }),
            ),
          );
          const logs = team.logLines.join("\n");
          assert.isAbove(team.logLines.length, 0);
          const secrets = [
            ...team.slack.issuedTokens(),
            ...directory(team).flatMap((user) => [user.id, user.realName, user.email ?? user.id]),
            "Newcomer Example",
            "newcomer@test.invalid",
            team.slack.teams.test.id,
            team.slack.teams.partner.id,
            team.slack.teams.partner.name,
            team.workspaceId,
            team.ada.user.id,
            team.linus.user.id,
          ];
          for (const secret of secrets) {
            assert.notInclude(logs, secret);
          }
        }),
      undefined,
      { pageSize: 3 },
    ),
  );
});
