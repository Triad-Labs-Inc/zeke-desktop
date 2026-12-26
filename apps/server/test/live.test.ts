import { assert, describe, it } from "@effect/vitest";
import {
  acceptInvitePath,
  Channel,
  ChannelList,
  channelMemberPath,
  channelMembersPath,
  channelMessagesPath,
  channelPath,
  CreatedInvite,
  desktopLinkScheme,
  InvalidWorkspaceRequest,
  joinChannelPath,
  leaveChannelPath,
  leaveWorkspacePath,
  LiveChecked,
  liveCheckPath,
  messageReactionPath,
  MemberList,
  liveSocketPath,
  MessageSent,
  NotSignedIn,
  ReactingTooFast,
  SignInUnavailable,
  workspaceChannelsPath,
  workspaceMemberPath,
  WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { RpcCallError } from "alchemy/Rpc";
import { channelRowsForTests } from "@zeke/db/testing";
import { Context, Effect, Logger, Option } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import { AndroidAssetLinks } from "../src/androidAssetLinks.ts";
import { AppleAppSiteAssociation } from "../src/appleAppSiteAssociation.ts";
import { Auth } from "../src/Auth.ts";
import { Channels } from "../src/Channels.ts";
import { Conversations } from "../src/Conversations.ts";
import { DatabaseHealth } from "../src/DatabaseHealth.ts";
import { DocRooms } from "../src/DocRooms.ts";
import { DocMedia } from "../src/DocMedia.ts";
import { Docs } from "../src/Docs.ts";
import { Spaces } from "../src/Spaces.ts";
import { Downloads } from "../src/Downloads.ts";
import { handleRequest } from "../src/handleRequest.ts";
import { Invites } from "../src/Invites.ts";
import {
  connectionHeader,
  decodeConnectRequest,
  type RoomCommand,
  type RoomMember,
} from "../src/live/roomProtocol.ts";
import { Members } from "../src/Members.ts";
import { CustomEmoji } from "../src/CustomEmoji.ts";
import { FileStore } from "../src/FileStore.ts";
import { MessageFiles } from "../src/MessageFiles.ts";
import { Messages } from "../src/Messages.ts";
import { Inbox } from "../src/Inbox.ts";
import { Search } from "../src/Search.ts";
import { NotificationSettings } from "../src/NotificationSettings.ts";
import { Push } from "../src/Push.ts";
import { Pins } from "../src/Pins.ts";
import { MessageDrafts } from "../src/MessageDrafts.ts";
import { SavedItems } from "../src/SavedItems.ts";
import { PushDevices } from "../src/PushDevices.ts";
import { Rooms } from "../src/Rooms.ts";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import { Slack } from "../src/Slack.ts";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { fakeSignedInAuth, makeTestFetch, type TestSession } from "./testBetterAuth.ts";
import { fakeRoomStatus, makeRecordingRooms } from "./testRooms.ts";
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
 * The live routes and what every write tells the workspace's room, against
 * the real local Postgres, with rooms that record what they get
 * (`testRooms.ts`). The team: Ada owns it, Grace is an admin, Linus a
 * member, Mary a guest, and Eve is outside it.
 */

/** The headers of a WebSocket upgrade, as the desktop app sends it. */
const upgradeHeaders = (token: string) => ({
  ...bearer(token),
  upgrade: "websocket",
  connection: "Upgrade",
  "sec-websocket-version": "13",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
});

/** `GET live` as `session`, as an upgrade. */
const openLive = (team: Team, session: TestSession, workspaceId = team.workspaceId) =>
  team.fetch(liveSocketPath(workspaceId), { headers: upgradeHeaders(session.token) });

/** The id of the team's "general" channel. */
const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.ada.token),
    });
    const list = yield* expectJson(response, 200, ChannelList);
    return list.channels.find((channel) => channel.isGeneral)?.id ?? "";
  });

/** The id of `session`'s notes, the first conversation in their list. */
const notesIdOf = (team: Team, session: TestSession) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(session.token),
    });
    const list = yield* expectJson(response, 200, ChannelList);
    return list.conversations[0]?.id ?? "";
  });

/** Creates a channel as `session` and answers it. */
const createChannel = (
  team: Team,
  session: TestSession,
  name: string,
  visibility: "public" | "private",
) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(
      workspaceChannelsPath(team.workspaceId),
      jsonRequest("POST", session.token, { name, visibility }),
    );
    return yield* expectJson(response, 200, Channel);
  });

/** What the routes told the team's room since the last call, emptying the record. */
const takeTold = (team: Team): Array<RoomCommand> => {
  const told = team.recordedRooms.told.splice(0);
  for (const entry of told) {
    assert.strictEqual(entry.workspaceId, team.workspaceId);
  }
  return told.map((entry) => entry.command);
};

/**
 * The time a `NotesRefreshed` command's read was taken (epoch
 * microseconds), to compare the command whole with what a test expects.
 */
const readAtOf = (command: RoomCommand | undefined): number => {
  const readAtMicros = command?.kind === "NotesRefreshed" ? command.read?.readAtMicros : undefined;
  assert.isDefined(readAtMicros);
  // Postgres' clock, close to ours.
  assert.isBelow(Math.abs((readAtMicros ?? 0) / 1000 - Date.now()), 60_000);
  return readAtMicros ?? 0;
};

/** A `NotesRefreshed` command's notes, by user. */
const notesOf = (command: RoomCommand | undefined) => {
  assert.strictEqual(command?.kind, "NotesRefreshed");
  return new Map<string, RoomMember>(
    command?.kind === "NotesRefreshed"
      ? (command.read?.notes ?? []).map((note) => [note.userId, note])
      : [],
  );
};

/** What the room hears when the read after a removal finds `userId` with no note. */
const ended = (userId: string, readAtMicros: number): RoomCommand => ({
  kind: "NotesRefreshed",
  read: { readAtMicros, notes: [], withoutNote: [userId] },
  channelsChangedFor: [userId],
  inChannel: null,
  isPublic: false,
  membersChanged: true,
  thenMessage: null,
});

describe("the live routes on a server without a database", () => {
  it.effect("answer 503: SignInUnavailable first, then WorkspacesUnavailable", () =>
    Effect.gen(function* () {
      const workspaceId = crypto.randomUUID();
      const requests = [
        [liveSocketPath(workspaceId), { headers: upgradeHeaders("token") }],
        [liveCheckPath(workspaceId), jsonRequest("POST", "token", {})],
      ] as const;
      for (const [path, init] of requests) {
        yield* expectJson(
          yield* makeTestFetch(Auth.unavailable)(path, init),
          503,
          SignInUnavailable,
        );
        yield* expectJson(
          yield* makeTestFetch(fakeSignedInAuth)(path, init),
          503,
          WorkspacesUnavailable,
        );
      }
    }),
  );

  it.effect("serve no other method or path", () =>
    Effect.gen(function* () {
      const workspaceId = crypto.randomUUID();
      const unserved: ReadonlyArray<readonly [string, string]> = [
        ["POST", liveSocketPath(workspaceId)],
        ["GET", liveCheckPath(workspaceId)],
        ["GET", `${liveSocketPath(workspaceId)}/other`],
        ["GET", `${liveCheckPath(workspaceId)}/more`],
      ];
      for (const [method, path] of unserved) {
        const response = yield* makeTestFetch(fakeSignedInAuth)(path, {
          method,
          headers: { "content-type": "application/json" },
          ...(method === "GET" ? {} : { body: "{}" }),
        });
        assert.strictEqual(response.status, 404, `${method} ${path}`);
      }
    }),
  );
});

describe("GET live", () => {
  it.live(
    "checks sign-in, then membership, then the upgrade, before anything reaches the room",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const path = liveSocketPath(team.workspaceId);
          yield* expectJson(
            yield* team.fetch(path, { headers: { upgrade: "websocket" } }),
            401,
            NotSignedIn,
          );
          // A browser's cookie does not sign a live route in.
          yield* expectJson(
            yield* team.fetch(path, { headers: { upgrade: "websocket", cookie: team.ada.cookie } }),
            401,
            NotSignedIn,
          );
          // Not a member, a workspace that does not exist and an id that is
          // not a uuid get one answer, upgrade or not.
          const notFound = yield* openLive(team, team.eve);
          const notFoundBody = yield* bodyText(notFound.clone());
          yield* expectJson(notFound, 404, WorkspaceNotFound);
          for (const response of [
            yield* openLive(team, team.eve, crypto.randomUUID()),
            yield* openLive(team, team.ada, "not-a-uuid"),
            yield* team.fetch(path, { headers: bearer(team.eve.token) }),
          ]) {
            assert.strictEqual(response.status, 404);
            assert.strictEqual(yield* bodyText(response), notFoundBody);
          }
          const noUpgrade = yield* team.fetch(path, { headers: bearer(team.ada.token) });
          assert.strictEqual(noUpgrade.status, 426);
          assert.strictEqual(noUpgrade.headers.get("upgrade"), "websocket");
          assert.deepStrictEqual(team.recordedRooms.connects, []);
        }),
      ),
    timeout,
  );

  it.live(
    "forwards the upgrade with the note read from Postgres, without the credentials or a forged note",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const secret = yield* createChannel(team, team.ada, "secret", "private");
          const response = yield* team.fetch(liveSocketPath(team.workspaceId), {
            headers: {
              ...upgradeHeaders(team.ada.token),
              cookie: team.ada.cookie,
              [connectionHeader]: JSON.stringify({ forged: true }),
              "x-zeke-anything": "dropped",
            },
          });
          assert.strictEqual(response.status, fakeRoomStatus);
          const [connected] = team.recordedRooms.connects;
          assert.isDefined(connected);
          if (connected === undefined) return;
          assert.strictEqual(connected.workspaceId, team.workspaceId);
          const { headers } = connected;
          assert.isUndefined(headers["authorization"]);
          assert.isUndefined(headers["cookie"]);
          assert.isUndefined(headers["x-zeke-anything"]);
          assert.strictEqual(headers["upgrade"], "websocket");
          const request = decodeConnectRequest(headers[connectionHeader] ?? "");
          assert.isTrue(Option.isSome(request));
          if (Option.isSome(request)) {
            assert.strictEqual(request.value.sessionId, team.ada.sessionId);
            assert.strictEqual(request.value.client, "desktop");
            assert.isAbove(request.value.sessionExpiresAt, Date.now());
            assert.deepStrictEqual(
              { ...request.value.note, channelIds: request.value.note.channelIds.toSorted() },
              {
                userId: team.ada.user.id,
                role: "owner",
                accessEndsAt: null,
                channelIds: [generalId, secret.id].toSorted(),
                conversationIds: [yield* notesIdOf(team, team.ada)],
                spaceIds: [],
                readAtMicros: request.value.note.readAtMicros,
              },
            );
            // When Postgres read it, in microseconds: close to our clock.
            assert.isBelow(Math.abs(request.value.note.readAtMicros / 1000 - Date.now()), 60_000);
          }
          // A guest's note carries their end date.
          const guestEnd = new Date(Date.now() + 60 * 60_000);
          const quinn = yield* team.signIn("Quinn");
          yield* team.add(quinn, "guest", guestEnd);
          assert.strictEqual((yield* openLive(team, quinn)).status, fakeRoomStatus);
          const guestRequest = decodeConnectRequest(
            team.recordedRooms.connects[1]?.headers[connectionHeader] ?? "",
          );
          assert.strictEqual(
            Option.getOrUndefined(guestRequest)?.note.accessEndsAt,
            guestEnd.getTime(),
          );
          // A mobile upgrade sends X-Zeke-Client: mobile, which is encoded in the connect request and stripped.
          const mobileResponse = yield* team.fetch(liveSocketPath(team.workspaceId), {
            headers: {
              ...upgradeHeaders(team.ada.token),
              "x-zeke-client": "mobile",
            },
          });
          assert.strictEqual(mobileResponse.status, fakeRoomStatus);
          const mobileConnect = team.recordedRooms.connects[2];
          assert.isDefined(mobileConnect);
          assert.isUndefined(mobileConnect?.headers["x-zeke-client"]);
          const mobileRequest = decodeConnectRequest(
            mobileConnect?.headers[connectionHeader] ?? "",
          );
          assert.strictEqual(Option.getOrUndefined(mobileRequest)?.client, "mobile");
        }),
      ),
    timeout,
  );

  it.live(
    "answers 503 when the room cannot be reached",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const fetch = makeTestFetch(team.auth, {
            workspaces: team.workspaces,
            routingNotes: RoutingNotes.fromDatabase(team.database),
            rooms: makeRecordingRooms({ forward: () => Effect.fail("down") }).rooms,
          });
          yield* expectJson(
            yield* fetch(liveSocketPath(team.workspaceId), {
              headers: upgradeHeaders(team.ada.token),
            }),
            503,
            WorkspacesUnavailable,
          );
        }),
      ),
    timeout,
  );
});

describe("POST live/check", () => {
  it.live(
    "hands the room the person's fresh note and session, after the usual checks",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const path = liveCheckPath(team.workspaceId);
          yield* expectJson(yield* team.fetch(path, { method: "POST" }), 401, NotSignedIn);
          yield* expectJson(
            yield* team.fetch(path, jsonRequest("POST", team.eve.token, {})),
            404,
            WorkspaceNotFound,
          );
          yield* expectJson(
            yield* team.fetch(path, { method: "POST", headers: bearer(team.linus.token) }),
            400,
            InvalidWorkspaceRequest,
          );
          assert.deepStrictEqual(team.recordedRooms.checks, []);
          yield* expectJson(
            yield* team.fetch(path, { method: "POST", headers: jsonHeaders(team.linus.token) }),
            200,
            LiveChecked,
          );
          const [checked] = team.recordedRooms.checks;
          assert.strictEqual(checked?.workspaceId, team.workspaceId);
          assert.strictEqual(checked?.input.sessionId, team.linus.sessionId);
          assert.strictEqual(checked?.input.note.userId, team.linus.user.id);
          assert.strictEqual(checked?.input.note.role, "member");
          assert.strictEqual(checked?.input.note.channelIds.length, 1);
          // Someone removed is refused.
          yield* expectJson(
            yield* team.fetch(workspaceMemberPath(team.workspaceId, team.linus.user.id), {
              method: "DELETE",
              headers: jsonHeaders(team.ada.token),
            }),
            200,
            MemberList,
          );
          yield* expectJson(
            yield* team.fetch(path, { method: "POST", headers: jsonHeaders(team.linus.token) }),
            404,
            WorkspaceNotFound,
          );
          assert.strictEqual(team.recordedRooms.checks.length, 1);
        }),
      ),
    timeout,
  );
});

describe("every write tells the workspace's room", () => {
  it.live(
    "a message: the channel's latest sequence, and whether it is public, never the text",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const secret = yield* createChannel(team, team.ada, "secret", "private");
          takeTold(team);
          const send = (channelId: string) =>
            team.fetch(
              channelMessagesPath(team.workspaceId, channelId),
              jsonRequest("POST", team.ada.token, {
                clientMessageId: crypto.randomUUID(),
                text: "zq-text-that-never-reaches-a-room",
              }),
            );
          const answers = [
            yield* expectJson(yield* send(generalId), 200, MessageSent),
            yield* expectJson(yield* send(generalId), 200, MessageSent),
            yield* expectJson(yield* send(secret.id), 200, MessageSent),
          ];
          // Each notice carries the channel's largest position: the new
          // message's own (the answer by sequence carries none).
          const positions = [
            ...(yield* onDatabase(team.database, channelRowsForTests(generalId))),
            ...(yield* onDatabase(team.database, channelRowsForTests(secret.id))),
          ].map((row) => row.position);
          assert.isTrue(answers.every((answer) => answer.message.position === undefined));
          const sent = { authorUserId: team.ada.user.id, inMainList: true, mentions: null };
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "ChannelMessage",
              channelId: generalId,
              sequence: 1,
              position: positions[0] ?? null,
              isPublic: true,
              sent,
            },
            {
              kind: "ChannelMessage",
              channelId: generalId,
              sequence: 2,
              position: positions[1] ?? null,
              isPublic: true,
              sent,
            },
            {
              kind: "ChannelMessage",
              channelId: secret.id,
              sequence: 1,
              position: positions[2] ?? null,
              isPublic: false,
              sent,
            },
          ]);
          // A refused send tells nothing: Mary, a guest, is not in general.
          const refused = yield* team.fetch(
            channelMessagesPath(team.workspaceId, generalId),
            jsonRequest("POST", team.mary.token, {
              clientMessageId: crypto.randomUUID(),
              text: "hi",
            }),
          );
          assert.strictEqual(refused.status, 404);
          assert.deepStrictEqual(takeTold(team), []);
          assert.notInclude(JSON.stringify(team.recordedRooms), "zq-text");
        }),
      ),
    timeout,
  );

  it.live(
    "channel writes: the changed person's fresh note, and a rename to everyone in the channel",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const secret = yield* createChannel(team, team.ada, "secret", "private");
          const created = takeTold(team);
          assert.strictEqual(created.length, 1);
          const adaNote = notesOf(created[0]).get(team.ada.user.id);
          assert.deepStrictEqual(adaNote?.channelIds.toSorted(), [generalId, secret.id].toSorted());
          assert.deepStrictEqual(created[0], {
            kind: "NotesRefreshed",
            read: {
              readAtMicros: readAtOf(created[0]),
              notes: adaNote === undefined ? [] : [adaNote],
              withoutNote: [],
            },
            channelsChangedFor: [team.ada.user.id],
            inChannel: null,
            isPublic: false,
            membersChanged: false,
            thenMessage: null,
          });

          // Ada adds Mary, the guest, to #secret; then removes her.
          const addMary = yield* team.fetch(
            channelMembersPath(team.workspaceId, secret.id),
            jsonRequest("POST", team.ada.token, { userId: team.mary.user.id }),
          );
          assert.strictEqual(addMary.status, 200);
          const added = takeTold(team);
          assert.deepStrictEqual(notesOf(added[0]).get(team.mary.user.id)?.channelIds, [secret.id]);
          assert.strictEqual(added.length, 1);
          // Everyone in #secret hears it too: its people changed.
          assert.strictEqual(added[0]?.kind === "NotesRefreshed" && added[0].inChannel, secret.id);
          // A private channel's people reach no one viewing it from outside.
          assert.strictEqual(added[0]?.kind === "NotesRefreshed" && added[0].isPublic, false);
          const removeMary = yield* team.fetch(
            channelMemberPath(team.workspaceId, secret.id, team.mary.user.id),
            { method: "DELETE", headers: jsonHeaders(team.ada.token) },
          );
          assert.strictEqual(removeMary.status, 200);
          const removed = takeTold(team);
          assert.deepStrictEqual(notesOf(removed[0]).get(team.mary.user.id)?.channelIds, []);
          assert.strictEqual(
            removed[0]?.kind === "NotesRefreshed" && removed[0].inChannel,
            secret.id,
          );

          // Linus joins and leaves a public channel.
          const news = yield* createChannel(team, team.ada, "news", "public");
          takeTold(team);
          for (const [path, expected] of [
            [joinChannelPath(team.workspaceId, news.id), [generalId, news.id]],
            [leaveChannelPath(team.workspaceId, news.id), [generalId]],
          ] as const) {
            const response = yield* team.fetch(path, {
              method: "POST",
              headers: jsonHeaders(team.linus.token),
            });
            assert.strictEqual(response.status, 200);
            const told = takeTold(team);
            assert.deepStrictEqual(
              notesOf(told[0]).get(team.linus.user.id)?.channelIds.toSorted(),
              [...expected].toSorted(),
            );
            assert.strictEqual(told[0]?.kind === "NotesRefreshed" && told[0].inChannel, news.id);
            // A public channel's people also reach those viewing it without having joined.
            assert.strictEqual(told[0]?.kind === "NotesRefreshed" && told[0].isPublic, true);
          }

          // A rename tells everyone in the channel, and the person who renamed it.
          const renamed = yield* team.fetch(
            channelPath(team.workspaceId, secret.id),
            jsonRequest("PATCH", team.ada.token, { name: "classified" }),
          );
          assert.strictEqual(renamed.status, 200);
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "ChannelsChanged",
              userIds: [team.ada.user.id],
              inChannel: secret.id,
              isPublic: false,
            },
          ]);
          // A public channel's rename also reaches those viewing it without having joined.
          const renamedPublic = yield* team.fetch(
            channelPath(team.workspaceId, news.id),
            jsonRequest("PATCH", team.ada.token, { name: "headlines" }),
          );
          assert.strictEqual(renamedPublic.status, 200);
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "ChannelsChanged",
              userIds: [team.ada.user.id],
              inChannel: news.id,
              isPublic: true,
            },
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "member writes: a role change refreshes the note, a removal or a departure ends access",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          takeTold(team);
          // Mary, a guest, becomes a member: she is in general now.
          const promoted = yield* team.fetch(
            workspaceMemberPath(team.workspaceId, team.mary.user.id),
            jsonRequest("PATCH", team.ada.token, { role: "member" }),
          );
          assert.strictEqual(promoted.status, 200);
          const told = takeTold(team);
          const maryNote = notesOf(told[0]).get(team.mary.user.id);
          assert.deepStrictEqual(maryNote, {
            userId: team.mary.user.id,
            role: "member",
            accessEndsAt: null,
            channelIds: [generalId],
            conversationIds: [yield* notesIdOf(team, team.mary)],
            spaceIds: [],
            readAtMicros: readAtOf(told[0]),
          });
          assert.deepStrictEqual(told[0], {
            kind: "NotesRefreshed",
            read: {
              readAtMicros: readAtOf(told[0]),
              notes: maryNote === undefined ? [] : [maryNote],
              withoutNote: [],
            },
            channelsChangedFor: [team.mary.user.id],
            inChannel: null,
            isPublic: false,
            membersChanged: true,
            thenMessage: null,
          });

          const removed = yield* team.fetch(
            workspaceMemberPath(team.workspaceId, team.linus.user.id),
            { method: "DELETE", headers: jsonHeaders(team.ada.token) },
          );
          assert.strictEqual(removed.status, 200);
          const removal = takeTold(team);
          // The read that found Linus gone came after the note that had him.
          assert.isAbove(readAtOf(removal[0]), maryNote?.readAtMicros ?? Number.POSITIVE_INFINITY);
          assert.deepStrictEqual(removal, [ended(team.linus.user.id, readAtOf(removal[0]))]);

          const left = yield* team.fetch(leaveWorkspacePath(team.workspaceId), {
            method: "POST",
            headers: jsonHeaders(team.grace.token),
          });
          assert.strictEqual(left.status, 200);
          const departure = takeTold(team);
          assert.deepStrictEqual(departure, [ended(team.grace.user.id, readAtOf(departure[0]))]);
        }),
      ),
    timeout,
  );

  it.live(
    "an accepted invite: the new member's note and a members change for everyone",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const created = yield* expectJson(
            yield* team.createInvite(team.ada, { role: "member" }),
            200,
            CreatedInvite,
          );
          takeTold(team);
          const code = new URL(created.link).hash.slice(1);
          const accepted = yield* team.fetch(
            acceptInvitePath,
            jsonRequest("POST", team.eve.token, { code }),
          );
          assert.strictEqual(accepted.status, 200);
          const told = takeTold(team);
          assert.deepStrictEqual(told, [
            {
              kind: "NotesRefreshed",
              read: {
                readAtMicros: readAtOf(told[0]),
                notes: [
                  {
                    userId: team.eve.user.id,
                    role: "member",
                    accessEndsAt: null,
                    channelIds: [generalId],
                    conversationIds: [yield* notesIdOf(team, team.eve)],
                    spaceIds: [],
                    readAtMicros: readAtOf(told[0]),
                  },
                ],
                withoutNote: [],
              },
              channelsChangedFor: [team.eve.user.id],
              inChannel: null,
              isPublic: false,
              membersChanged: true,
              thenMessage: null,
            },
          ]);
          // Accepting again changes nothing and tells nothing.
          yield* team.fetch(acceptInvitePath, jsonRequest("POST", team.eve.token, { code }));
          assert.deepStrictEqual(takeTold(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "a sign-out: every workspace of the person closes that session's connections",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          takeTold(team);
          const signOut = yield* team.fetch("/api/auth/sign-out", {
            method: "POST",
            headers: {
              ...bearer(team.linus.token),
              origin: `${desktopLinkScheme.development}:/`,
              "content-type": "application/json",
            },
            body: "{}",
          });
          assert.strictEqual(signOut.status, 200);
          assert.deepStrictEqual(team.recordedRooms.told.splice(0), [
            {
              workspaceId: team.workspaceId,
              command: { kind: "SessionEnded", sessionId: team.linus.sessionId },
            },
          ]);
          // A sign-out without a session tells nothing.
          yield* team.fetch("/api/auth/sign-out", {
            method: "POST",
            headers: {
              origin: `${desktopLinkScheme.development}:/`,
              "content-type": "application/json",
            },
            body: "{}",
          });
          assert.deepStrictEqual(team.recordedRooms.told, []);
        }),
      ),
    timeout,
  );
});

/**
 * The Worker's handler with `rooms`, every log it writes collected in
 * `logLines`.
 */
const fetchWithRooms = (
  team: Team,
  rooms: Rooms["Service"],
  logLines: Array<string>,
  routingNotes: RoutingNotes["Service"] = RoutingNotes.fromDatabase(team.database),
) => {
  const collectLogs = Logger.make((options) => {
    logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
  });
  const handler = HttpEffect.toWebHandler(
    handleRequest
      .pipe(
        Effect.provideService(Docs, Docs.unavailable),
        Effect.provideService(Spaces, Spaces.unavailable),
        Effect.provideService(DocMedia, DocMedia.unavailable),
        Effect.provideService(DocRooms, DocRooms.none),
      )
      .pipe(
        Effect.provideService(AppleAppSiteAssociation, AppleAppSiteAssociation.none),
        Effect.provideService(AndroidAssetLinks, AndroidAssetLinks.none),
      )
      .pipe(
        Effect.provideService(DatabaseHealth, DatabaseHealth.none),
        Effect.provideService(Auth, team.auth),
        Effect.provideService(Workspaces, team.workspaces),
        Effect.provideService(Members, team.members),
        Effect.provideService(Invites, Invites.unavailable),
        Effect.provideService(Channels, team.channels),
        Effect.provideService(Conversations, team.conversations),
        Effect.provideService(Messages, team.messages),
        Effect.provideService(MessageFiles, MessageFiles.unavailable),
        Effect.provideService(FileStore, FileStore.unavailable),
        Effect.provideService(CustomEmoji, CustomEmoji.unavailable),
        // One provide for the account's services: a pipe takes at most 20 steps.
        Effect.provide(
          Context.make(NotificationSettings, NotificationSettings.unavailable).pipe(
            Context.add(PushDevices, PushDevices.unavailable),
            Context.add(Push, Push.none),
            Context.add(Pins, Pins.unavailable),
            Context.add(SavedItems, SavedItems.unavailable),
            Context.add(MessageDrafts, MessageDrafts.unavailable),
          ),
        ),
        Effect.provideService(Inbox, Inbox.unavailable),
        Effect.provideService(Search, Search.unavailable),
        Effect.provideService(RoutingNotes, routingNotes),
        Effect.provideService(Rooms, rooms),
        Effect.provideService(Downloads, Downloads.none),
        Effect.provideService(Slack, Slack.unavailable),
        Effect.provideService(LinkPreviews, LinkPreviews.none),
        Effect.provide(Logger.layer([collectLogs])),
      ),
  );
  return (path: string, init: RequestInit) =>
    Effect.promise(() => handler(new Request(new URL(path, "http://localhost:1337"), init)));
};

/** Sends a message as Ada through `fetch`, answering the status and how long it took. */
const timedSend = (team: Team, fetch: ReturnType<typeof fetchWithRooms>, channelId: string) =>
  Effect.gen(function* () {
    const started = Date.now();
    const response = yield* fetch(
      channelMessagesPath(team.workspaceId, channelId),
      jsonRequest("POST", team.ada.token, { clientMessageId: crypto.randomUUID(), text: "hi" }),
    );
    return { status: response.status, milliseconds: Date.now() - started };
  });

describe("a room that fails or hangs", () => {
  it.live(
    "neither fails nor slows the write, and is logged without ids",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const logLines: Array<string> = [];

          // As in a Worker: the notice runs in the background.
          const hanging = makeRecordingRooms({
            tell: () => Effect.never,
            inBackground: (effect) => Effect.forkDetach(effect).pipe(Effect.asVoid),
          }).rooms;
          const fast = yield* timedSend(team, fetchWithRooms(team, hanging, logLines), generalId);
          assert.strictEqual(fast.status, 200);
          assert.isBelow(fast.milliseconds, 1_000);

          const failing = makeRecordingRooms({
            tell: () => Effect.die(new Error(`room ${team.workspaceId} exploded`)),
          }).rooms;
          assert.strictEqual(
            (yield* timedSend(team, fetchWithRooms(team, failing, logLines), generalId)).status,
            200,
          );

          // Even waited for, a hanging room is given up after two seconds.
          const hangingInline = makeRecordingRooms({ tell: () => Effect.never }).rooms;
          const bounded = yield* timedSend(
            team,
            fetchWithRooms(team, hangingInline, logLines),
            generalId,
          );
          assert.strictEqual(bounded.status, 200);
          assert.isBelow(bounded.milliseconds, 3_500);

          const everything = logLines.join("\n");
          assert.include(everything, "Telling a room about a change failed.");
          assert.include(everything, "Telling a room about a change failed: it timed out.");
          assert.notInclude(everything, team.workspaceId);
          assert.notInclude(everything, generalId);
          assert.notInclude(everything, "exploded");
        }),
      ),
    timeout,
  );
});

describe("a room that cannot say who is online", () => {
  it.live(
    "still sends a message with <!here>, which then counts for nobody, logged without ids",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const logLines: Array<string> = [];
          const sendHere = (rooms: Rooms["Service"]) =>
            Effect.gen(function* () {
              const started = Date.now();
              const response = yield* fetchWithRooms(
                team,
                rooms,
                logLines,
              )(
                channelMessagesPath(team.workspaceId, generalId),
                jsonRequest("POST", team.ada.token, {
                  clientMessageId: crypto.randomUUID(),
                  text: "<!here> lunch",
                }),
              );
              const sent = yield* expectJson(response, 200, MessageSent);
              return { sent, milliseconds: Date.now() - started };
            });
          const failing = makeRecordingRooms({
            online: () => Effect.die(new Error(`room ${team.workspaceId} exploded`)),
          }).rooms;
          const failed = yield* sendHere(failing);
          assert.isTrue(failed.sent.message.mentions?.here);
          const hanging = makeRecordingRooms({ online: () => Effect.never }).rooms;
          const hung = yield* sendHere(hanging);
          assert.isBelow(hung.milliseconds, 3_500);
          const everything = logLines.join("\n");
          assert.include(everything, "Asking a room who is online failed.");
          assert.include(everything, "Asking a room who is online failed: it timed out.");
          assert.notInclude(everything, team.workspaceId);
          assert.notInclude(everything, "exploded");
        }),
      ),
    timeout,
  );
});

describe("a room that cannot count a reaction", () => {
  it.live(
    "refuses the reaction with 429 ReactingTooFast on a failure or a timeout, logged without ids",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sent = yield* expectJson(
            yield* team.fetch(
              channelMessagesPath(team.workspaceId, generalId),
              jsonRequest("POST", team.ada.token, {
                clientMessageId: crypto.randomUUID(),
                text: "react to me",
              }),
            ),
            200,
            MessageSent,
          );
          const logLines: Array<string> = [];
          const reactWith = (rooms: Rooms["Service"], emoji: string) =>
            Effect.gen(function* () {
              const started = Date.now();
              const response = yield* fetchWithRooms(
                team,
                rooms,
                logLines,
              )(messageReactionPath(team.workspaceId, generalId, sent.message.id, emoji), {
                method: "PUT",
                headers: jsonHeaders(team.linus.token),
              });
              yield* expectJson(response, 429, ReactingTooFast);
              return Date.now() - started;
            });
          yield* reactWith(
            makeRecordingRooms({
              admitReaction: () => Effect.die(new Error(`room ${team.workspaceId} exploded`)),
            }).rooms,
            "👍",
          );
          // What Cloudflare answers for a room with too many requests queued.
          yield* reactWith(
            makeRecordingRooms({
              admitReaction: () =>
                Effect.fail(
                  new RpcCallError({
                    method: "admitReaction",
                    cause: new Error("Durable Object is overloaded. Too many requests queued."),
                  }),
                ),
            }).rooms,
            "🚀",
          );
          const hung = yield* reactWith(
            makeRecordingRooms({ admitReaction: () => Effect.never }).rooms,
            "🎉",
          );
          assert.isBelow(hung, 2_500);
          const everything = logLines.join("\n");
          assert.include(everything, "Asking a room to count a reaction failed.");
          assert.include(everything, "Asking a room to count a reaction failed: it timed out.");
          assert.notInclude(everything, team.workspaceId);
          assert.notInclude(everything, "exploded");
        }),
      ),
    timeout,
  );
});

describe("the work after a write", () => {
  it.live(
    "keeps a person invited back before the removal's read ran: their note, not a removal",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          // Background work waits here until the test runs it, as a slow
          // Worker might run it after the next request.
          const waiting: Array<Effect.Effect<void>> = [];
          const recorded = makeRecordingRooms({
            inBackground: (effect) => Effect.sync(() => void waiting.push(effect)),
          });
          const fetch = makeTestFetch(team.auth, {
            workspaces: team.workspaces,
            members: team.members,
            routingNotes: team.routingNotes,
            rooms: recorded.rooms,
          });
          const removed = yield* fetch(workspaceMemberPath(team.workspaceId, team.linus.user.id), {
            method: "DELETE",
            headers: jsonHeaders(team.ada.token),
          });
          assert.strictEqual(removed.status, 200);
          // The route answered before anything was read or told.
          assert.deepStrictEqual(recorded.told, []);
          assert.lengthOf(waiting, 1);
          // Linus is invited back, then the removal's work runs.
          yield* team.add(team.linus, "member");
          while (waiting.length > 0) {
            yield* waiting.shift() ?? Effect.void;
          }
          const [told] = recorded.told.map((entry) => entry.command);
          assert.strictEqual(told?.kind, "NotesRefreshed");
          if (told?.kind !== "NotesRefreshed") return;
          assert.deepStrictEqual(told.read?.withoutNote, []);
          assert.deepStrictEqual(
            told.read?.notes.map((note) => note.userId),
            [team.linus.user.id],
          );
          assert.isTrue(told.membersChanged);
          assert.lengthOf(recorded.told, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "a notes read that fails, dies or hangs neither fails nor slows the write, and is logged without ids",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const logLines: Array<string> = [];
          const realNotes = RoutingNotes.fromDatabase(team.database);
          /** Changes Mary's role to `role` with `forUsers` in place of the real read, and times it. */
          const changeRole = (
            role: "member" | "guest",
            forUsers: RoutingNotes["Service"]["forUsers"],
            inBackground?: (effect: Effect.Effect<void>) => Effect.Effect<void>,
          ) =>
            Effect.gen(function* () {
              const recorded = makeRecordingRooms(
                inBackground === undefined ? {} : { inBackground },
              );
              const fetch = fetchWithRooms(
                team,
                recorded.rooms,
                logLines,
                RoutingNotes.of({
                  forMember: realNotes.forMember,
                  forUsers,
                  forUsersInWorkspace: realNotes.forUsersInWorkspace,
                  forChannel: realNotes.forChannel,
                }),
              );
              const started = Date.now();
              const response = yield* fetch(
                workspaceMemberPath(team.workspaceId, team.mary.user.id),
                jsonRequest("PATCH", team.ada.token, { role }),
              );
              return {
                status: response.status,
                milliseconds: Date.now() - started,
                told: recorded.told,
              };
            });

          const dying = yield* changeRole("member", () =>
            Effect.die(new Error(`notes of ${team.mary.user.id} exploded`)),
          );
          assert.strictEqual(dying.status, 200);
          assert.deepStrictEqual(dying.told, []);

          // A failed read still tells the room to reload, keeping its notes.
          const failing = yield* changeRole("guest", () =>
            Effect.fail(new WorkspacesUnavailable({ message: "Not now." })),
          );
          assert.strictEqual(failing.status, 200);
          assert.deepStrictEqual(
            failing.told.map((entry) => entry.command),
            [
              {
                kind: "NotesRefreshed",
                read: null,
                channelsChangedFor: [team.mary.user.id],
                inChannel: null,
                isPublic: false,
                membersChanged: true,
                thenMessage: null,
              },
            ],
          );

          // As in a Worker: the work runs in the background.
          const hanging = yield* changeRole(
            "member",
            () => Effect.never,
            (effect) => Effect.forkDetach(effect).pipe(Effect.asVoid),
          );
          assert.strictEqual(hanging.status, 200);
          assert.isBelow(hanging.milliseconds, 1_000);

          const everything = logLines.join("\n");
          assert.include(everything, "Live work after a write failed.");
          assert.notInclude(everything, team.mary.user.id);
          assert.notInclude(everything, team.workspaceId);
          assert.notInclude(everything, "exploded");
        }),
      ),
    timeout,
  );
});
