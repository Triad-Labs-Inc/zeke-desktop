import { assert, describe, it } from "@effect/vitest";
import {
  archivedChannelRefusal,
  Channel,
  ChannelArchived,
  channelArchivePath,
  channelDescriptionMaxLength,
  channelDescriptionPath,
  ChannelList,
  channelMembersPath,
  ChannelMemberList,
  channelMessagesPath,
  ChannelNotFound,
  channelPath,
  conversationsPath,
  InvalidWorkspaceRequest,
  joinChannelPath,
  OpenedConversation,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
} from "@zeke/shared";
import { Effect } from "effect";
import type { TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  expectJson,
  jsonHeaders,
  jsonRequest,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * `PUT …/channels/<channelId>/description` and `…/archive` against the real
 * local Postgres with real sessions (see `testRoutes.ts`): Ada owns the
 * team, Grace is an admin, Linus a member, Mary a guest, Eve outside it.
 */

const put = (team: Team, session: TestSession, path: string, body: unknown) =>
  team.fetch(path, jsonRequest("PUT", session.token, body));

const create = (team: Team, session: TestSession, name: string, visibility = "public") =>
  Effect.flatMap(
    team.fetch(
      workspaceChannelsPath(team.workspaceId),
      jsonRequest("POST", session.token, { name, visibility }),
    ),
    (response) => expectJson(response, 200, Channel),
  );

const generalOf = (team: Team) =>
  Effect.flatMap(
    team.fetch(workspaceChannelsPath(team.workspaceId), { headers: bearer(team.ada.token) }),
    (response) =>
      Effect.map(expectJson(response, 200, ChannelList), (list) => list.channels[0]?.id ?? ""),
  );

const addTo = (team: Team, session: TestSession, channelId: string, userId: string) =>
  Effect.flatMap(
    team.fetch(
      channelMembersPath(team.workspaceId, channelId),
      jsonRequest("POST", session.token, { userId }),
    ),
    (response) => expectJson(response, 200, ChannelMemberList),
  );

/** What the routes told the rooms since the last call, emptied. */
const toldKinds = (team: Team) =>
  team.recordedRooms.told.splice(0).map((entry) => entry.command.kind);

describe("a channel's description route", () => {
  it.live(
    "saves it trimmed for whoever runs the channel and tells its people once",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const design = yield* create(team, team.linus, "design");
          const path = channelDescriptionPath(team.workspaceId, design.id);
          toldKinds(team);
          const saved = yield* expectJson(
            yield* put(team, team.linus, path, { description: "  Specs and reviews  " }),
            200,
            Channel,
          );
          assert.strictEqual(saved.description, "Specs and reviews");
          assert.deepStrictEqual(toldKinds(team), ["ChannelsChanged"]);
          // The same again tells nobody.
          yield* expectJson(
            yield* put(team, team.linus, path, { description: "Specs and reviews" }),
            200,
            Channel,
          );
          assert.deepStrictEqual(toldKinds(team), []);
          const cleared = yield* expectJson(
            yield* put(team, team.linus, path, { description: null }),
            200,
            Channel,
          );
          assert.strictEqual(cleared.description, null);

          // Owners and admins describe general.
          const general = yield* expectJson(
            yield* put(
              team,
              team.grace,
              channelDescriptionPath(team.workspaceId, yield* generalOf(team)),
              {
                description: "Everyone",
              },
            ),
            200,
            Channel,
          );
          assert.strictEqual(general.description, "Everyone");
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a bad body, a member or guest who does not run it, and an outsider",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const design = yield* create(team, team.grace, "design");
          yield* addTo(team, team.grace, design.id, team.linus.user.id);
          yield* addTo(team, team.grace, design.id, team.mary.user.id);
          const path = channelDescriptionPath(team.workspaceId, design.id);
          for (const body of [
            { description: "x".repeat(channelDescriptionMaxLength + 1) },
            { description: "a\u0000b" },
            { description: 42 },
            {},
          ]) {
            yield* expectJson(
              yield* put(team, team.grace, path, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
          for (const session of [team.linus, team.mary]) {
            yield* expectJson(
              yield* put(team, session, path, { description: "Mine" }),
              403,
              WorkspaceActionNotAllowed,
            );
          }
          const secret = yield* create(team, team.linus, "secret", "private");
          yield* expectJson(
            yield* put(team, team.ada, channelDescriptionPath(team.workspaceId, secret.id), {
              description: "Peek",
            }),
            404,
            ChannelNotFound,
          );
        }),
      ),
    timeout,
  );
});

describe("a channel's archive route", () => {
  it.live(
    "archives and unarchives, tells its people, and makes the channel read-only meanwhile",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const design = yield* create(team, team.linus, "design");
          const path = channelArchivePath(team.workspaceId, design.id);
          toldKinds(team);
          const archived = yield* expectJson(
            yield* put(team, team.linus, path, { archived: true }),
            200,
            Channel,
          );
          assert.isNotNull(archived.archivedAt ?? null);
          assert.isTrue(archived.isInChannel);
          assert.deepStrictEqual(toldKinds(team), ["ChannelsChanged"]);

          const post = yield* expectJson(
            yield* team.fetch(
              channelMessagesPath(team.workspaceId, design.id),
              jsonRequest("POST", team.linus.token, {
                clientMessageId: crypto.randomUUID(),
                text: "Still here?",
              }),
            ),
            403,
            ChannelArchived,
          );
          assert.strictEqual(post.message, archivedChannelRefusal);
          yield* expectJson(
            yield* team.fetch(joinChannelPath(team.workspaceId, design.id), {
              method: "POST",
              headers: jsonHeaders(team.grace.token),
            }),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* team.fetch(
              channelPath(team.workspaceId, design.id),
              jsonRequest("PATCH", team.linus.token, { name: "design-old" }),
            ),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* put(team, team.linus, channelDescriptionPath(team.workspaceId, design.id), {
              description: "Late",
            }),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* team.fetch(
              channelMembersPath(team.workspaceId, design.id),
              jsonRequest("POST", team.linus.token, { userId: team.ada.user.id }),
            ),
            403,
            WorkspaceActionNotAllowed,
          );

          const back = yield* expectJson(
            yield* put(team, team.linus, path, { archived: false }),
            200,
            Channel,
          );
          assert.strictEqual(back.archivedAt, null);
        }),
      ),
    timeout,
  );

  it.live(
    "never archives general or a conversation, and refuses members and guests who do not run it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          for (const session of [team.ada, team.grace]) {
            yield* expectJson(
              yield* put(
                team,
                session,
                channelArchivePath(team.workspaceId, yield* generalOf(team)),
                {
                  archived: true,
                },
              ),
              403,
              WorkspaceActionNotAllowed,
            );
          }
          const opened = yield* expectJson(
            yield* team.fetch(
              conversationsPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { userIds: [team.ada.user.id] }),
            ),
            200,
            OpenedConversation,
          );
          yield* expectJson(
            yield* put(
              team,
              team.linus,
              channelArchivePath(team.workspaceId, opened.conversation.id),
              {
                archived: true,
              },
            ),
            403,
            WorkspaceActionNotAllowed,
          );

          const design = yield* create(team, team.grace, "design");
          yield* addTo(team, team.grace, design.id, team.linus.user.id);
          yield* addTo(team, team.grace, design.id, team.mary.user.id);
          const path = channelArchivePath(team.workspaceId, design.id);
          for (const session of [team.linus, team.mary]) {
            yield* expectJson(
              yield* put(team, session, path, { archived: true }),
              403,
              WorkspaceActionNotAllowed,
            );
          }
          yield* expectJson(
            yield* put(team, team.grace, path, { archived: "yes" }),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );
});
