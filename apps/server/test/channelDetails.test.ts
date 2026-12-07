import { assert, describe, it } from "@effect/vitest";
import { setChannelArchivedForTests } from "@zeke/db/testing";
import {
  Channel,
  ChannelList,
  channelDescriptionMaxLength,
  InvalidWorkspaceRequest,
  joinChannelPath,
  PublicChannelList,
  publicChannelsPath,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
} from "@zeke/shared";
import { Effect } from "effect";
import {
  bearer,
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  onDatabase,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * A channel's details over the channel routes, against the real local
 * Postgres: its description, who created it and when, and archived
 * channels. The team is `testRoutes.ts`'s: Ada owns it, Grace is an admin,
 * Linus a member, Mary a guest.
 */

const create = (team: Team, body: object) =>
  team.fetch(workspaceChannelsPath(team.workspaceId), jsonRequest("POST", team.linus.token, body));

const browse = (team: Team, token: string) =>
  team.fetch(publicChannelsPath(team.workspaceId), { headers: bearer(token) });

describe("a channel's description over the routes", () => {
  it.live(
    "is saved trimmed, blank as none, refused past the limit, and read back with its creator",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const design = yield* expectJson(
            yield* create(team, {
              name: "design",
              visibility: "public",
              description: "  Specs and reviews  ",
            }),
            200,
            Channel,
          );
          assert.strictEqual(design.description, "Specs and reviews");
          assert.strictEqual(design.createdByName, "Linus");
          assert.isDefined(design.createdAt);
          assert.strictEqual(design.archivedAt, null);

          const blank = yield* expectJson(
            yield* create(team, { name: "blank", visibility: "public", description: "  " }),
            200,
            Channel,
          );
          assert.strictEqual(blank.description, null);
          // An app from before descriptions still creates channels.
          const older = yield* expectJson(
            yield* create(team, { name: "older", visibility: "private" }),
            200,
            Channel,
          );
          assert.strictEqual(older.description, null);

          yield* expectJson(
            yield* create(team, {
              name: "too-long",
              visibility: "public",
              description: "x".repeat(channelDescriptionMaxLength + 1),
            }),
            400,
            InvalidWorkspaceRequest,
          );

          const browsed = yield* expectJson(
            yield* browse(team, team.grace.token),
            200,
            PublicChannelList,
          );
          const seen = browsed.channels.find((channel) => channel.id === design.id);
          assert.strictEqual(seen?.description, "Specs and reviews");
          assert.strictEqual(seen?.createdByName, "Linus");
          // No private channel, and never anyone's id or email.
          assert.isFalse(browsed.channels.some((channel) => channel.id === older.id));
          const body = yield* bodyText(yield* browse(team, team.grace.token));
          assert.notInclude(body, team.linus.user.id);
          assert.notInclude(body, team.linus.user.email);
        }),
      ),
    timeout,
  );
});

describe("an archived channel over the routes", () => {
  it.live(
    "is listed and browsed with when it was archived, and refused to whoever joins it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const old = yield* expectJson(
            yield* create(team, { name: "old-project", visibility: "public" }),
            200,
            Channel,
          );
          yield* onDatabase(
            team.database,
            setChannelArchivedForTests({
              workspaceId: team.workspaceId,
              channelId: old.id,
              archivedAt: new Date("2026-11-30T09:00:00.000Z"),
            }),
          );
          const own = yield* expectJson(
            yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
              headers: bearer(team.linus.token),
            }),
            200,
            ChannelList,
          );
          const listed = own.channels.find((channel) => channel.id === old.id);
          assert.strictEqual(listed?.archivedAt?.toJSON(), "2026-11-30T09:00:00.000Z");

          const browsed = yield* expectJson(
            yield* browse(team, team.grace.token),
            200,
            PublicChannelList,
          );
          assert.isTrue(browsed.channels.some((channel) => channel.id === old.id));

          yield* expectJson(
            yield* team.fetch(joinChannelPath(team.workspaceId, old.id), {
              method: "POST",
              headers: jsonHeaders(team.grace.token),
            }),
            403,
            WorkspaceActionNotAllowed,
          );
          // A guest still browses nothing.
          yield* expectJson(yield* browse(team, team.mary.token), 403, WorkspaceActionNotAllowed);
        }),
      ),
    timeout,
  );
});
