import { assert, describe, it } from "@effect/vitest";
import { insertMessagesForTests } from "@zeke/db/testing";
import {
  Channel,
  ChannelList,
  ChannelMemberList,
  channelMemberPath,
  channelMembersPath,
  channelMessagesPath,
  ChannelNotFound,
  channelPath,
  ChannelSequences,
  channelSequencesPath,
  ConversationCandidateList,
  ConversationHidden,
  ConversationPersonGone,
  conversationCandidatesPath,
  conversationHistoryCopyLimit,
  conversationPeoplePath,
  conversationsPath,
  findConversationPath,
  FoundConversation,
  hideConversationPath,
  InvalidWorkspaceRequest,
  joinChannelPath,
  leaveChannelPath,
  MemberNotFound,
  MessagePage,
  MessageSent,
  NotSignedIn,
  OpenedConversation,
  SignInUnavailable,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  workspaceMemberPath,
  WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import { Auth } from "../src/Auth.ts";
import { authFromBetterAuth } from "../src/betterAuth.ts";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import {
  fakeSignedInAuth,
  makeSignInServer,
  makeTestFetch,
  type TestSession,
} from "./testBetterAuth.ts";
import { makeRecordingRooms, withoutPosition } from "./testRooms.ts";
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
 * The conversation routes, and what the channel and message routes answer
 * for a conversation, against the real local Postgres with real Better
 * Auth sessions (see `testRoutes.ts`). The team: Ada owns it, Grace is an
 * admin, Linus a member, Mary a guest, and Eve is outside it.
 */

/** `POST …/conversations` as `session` with `userIds`: the raw response. */
const startRaw = (team: Team, session: TestSession, userIds: ReadonlyArray<string>) =>
  team.fetch(conversationsPath(team.workspaceId), jsonRequest("POST", session.token, { userIds }));

/** Starts (or opens) a conversation as `session`, answering the decoded answer. */
const start = (team: Team, session: TestSession, userIds: ReadonlyArray<string>) =>
  Effect.flatMap(startRaw(team, session, userIds), (response) =>
    expectJson(response, 200, OpenedConversation),
  );

/** `POST …/conversations/<id>/people` as `session`: the raw response. */
const addPeopleRaw = (
  team: Team,
  session: TestSession,
  channelId: string,
  userIds: ReadonlyArray<string>,
  history: "shared" | "none",
) =>
  team.fetch(
    conversationPeoplePath(team.workspaceId, channelId),
    jsonRequest("POST", session.token, { userIds, history }),
  );

/** Sends `text` as `session`. */
const send = (team: Team, session: TestSession, channelId: string, text: string) =>
  team.fetch(
    channelMessagesPath(team.workspaceId, channelId),
    jsonRequest("POST", session.token, { clientMessageId: crypto.randomUUID(), text }),
  );

/** A `GET` of `path` as `session`. */
const read = (team: Team, session: TestSession, path: string) =>
  team.fetch(path, { headers: bearer(session.token) });

/** `session`'s own `ChannelList`. */
const listOf = (team: Team, session: TestSession) =>
  Effect.flatMap(read(team, session, workspaceChannelsPath(team.workspaceId)), (response) =>
    expectJson(response, 200, ChannelList),
  );

/** The ids of the conversations in `session`'s list. */
const conversationIdsOf = (team: Team, session: TestSession) =>
  Effect.map(listOf(team, session), (list) => list.conversations.map((entry) => entry.id));

/** What the routes told the rooms since the last call, emptied. */
const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => withoutPosition(entry.command));

/** Puts Mary, the guest, in a new private channel of Linus's, so the two may converse. */
const shareAChannelWithMary = (team: Team) =>
  Effect.gen(function* () {
    const channel = yield* expectJson(
      yield* team.fetch(
        workspaceChannelsPath(team.workspaceId),
        jsonRequest("POST", team.ada.token, { name: "with-mary", visibility: "private" }),
      ),
      200,
      Channel,
    );
    for (const userId of [team.mary.user.id, team.linus.user.id]) {
      yield* expectJson(
        yield* team.fetch(
          channelMembersPath(team.workspaceId, channel.id),
          jsonRequest("POST", team.ada.token, { userId }),
        ),
        200,
        ChannelMemberList,
      );
    }
    return channel.id;
  });

describe("the conversation routes", () => {
  it.live(
    "start, find, list, message, add people with the history, and hide",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const [adasNotes] = yield* conversationIdsOf(team, team.ada);
          const [linussNotes] = yield* conversationIdsOf(team, team.linus);
          const notFound = yield* expectJson(
            yield* team.fetch(
              findConversationPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { userIds: [team.linus.user.id] }),
            ),
            200,
            FoundConversation,
          );
          assert.isNull(notFound.conversation);

          takeTold(team);
          const started = yield* start(team, team.ada, [team.linus.user.id]);
          assert.isTrue(started.created);
          const pair = started.conversation.id;
          assert.deepStrictEqual(
            started.conversation.people.map((person) => [person.name, person.isInWorkspace]),
            [
              ["Ada", true],
              ["Linus", true],
            ],
          );
          assert.isNull(started.conversation.lastEntryAt);
          assert.isFalse(started.conversation.isNotes);
          assert.deepStrictEqual(
            (yield* listOf(team, team.ada)).conversations.map((entry) => entry.isNotes),
            [true, false],
          );
          // Only Ada's note and list changed: Linus's change with its first entry.
          const startTold = takeTold(team);
          assert.strictEqual(startTold.length, 1);
          const refreshed = startTold[0];
          assert.strictEqual(refreshed?.kind, "NotesRefreshed");
          if (refreshed?.kind === "NotesRefreshed") {
            assert.deepStrictEqual(refreshed.channelsChangedFor, [team.ada.user.id]);
            assert.deepStrictEqual(
              refreshed.read?.notes.map((note) => note.userId),
              [team.ada.user.id],
            );
            for (const note of refreshed.read?.notes ?? []) {
              assert.include(note.conversationIds, pair);
              assert.notInclude(note.channelIds, pair);
            }
          }
          assert.deepStrictEqual(yield* conversationIdsOf(team, team.ada), [adasNotes, pair]);
          assert.deepStrictEqual(yield* conversationIdsOf(team, team.linus), [linussNotes]);
          // Neither channel list holds it as a channel.
          for (const session of [team.ada, team.linus]) {
            assert.notInclude(
              (yield* listOf(team, session)).channels.map((channel) => channel.id),
              pair,
            );
          }

          // Opening it creates nothing and tells only Linus, with his note.
          const again = yield* start(team, team.linus, [team.ada.user.id, team.linus.user.id]);
          assert.deepStrictEqual([again.conversation.id, again.created], [pair, false]);
          const againTold = takeTold(team);
          assert.strictEqual(againTold.length, 1);
          const opened = againTold[0];
          assert.strictEqual(opened?.kind, "NotesRefreshed");
          if (opened?.kind === "NotesRefreshed") {
            assert.deepStrictEqual(opened.channelsChangedFor, [team.linus.user.id]);
            assert.include(opened.read?.notes[0]?.conversationIds ?? [], pair);
          }
          const found = yield* expectJson(
            yield* team.fetch(
              findConversationPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { userIds: [team.linus.user.id] }),
            ),
            200,
            FoundConversation,
          );
          assert.strictEqual(found.conversation?.id, pair);

          // Messages go through the channel message routes.
          const sent = yield* expectJson(
            yield* send(team, team.ada, pair, "hello"),
            200,
            MessageSent,
          );
          assert.isNull(sent.message.event);
          assert.deepStrictEqual(
            takeTold(team).map((command) => command.kind),
            ["ChannelMessage", "NotesRefreshed"],
          );
          yield* expectJson(yield* send(team, team.linus, pair, "hi"), 200, MessageSent);
          const members = yield* expectJson(
            yield* read(team, team.linus, channelMembersPath(team.workspaceId, pair)),
            200,
            ChannelMemberList,
          );
          assert.deepStrictEqual(members.members.map((member) => member.name).toSorted(), [
            "Ada",
            "Linus",
          ]);

          // Adding Grace with the history makes a new conversation.
          takeTold(team);
          const added = yield* expectJson(
            yield* addPeopleRaw(team, team.linus, pair, [team.grace.user.id], "shared"),
            200,
            OpenedConversation,
          );
          assert.isTrue(added.created);
          const trio = added.conversation.id;
          const addTold = takeTold(team);
          assert.deepStrictEqual(
            addTold.map((command) => command.kind),
            ["NotesRefreshed", "ChannelMessage", "ChannelMessage"],
          );
          assert.deepStrictEqual(addTold.slice(1), [
            // History lines: they never count as unread.
            { kind: "ChannelMessage", channelId: pair, sequence: 3, isPublic: false, sent: null },
            { kind: "ChannelMessage", channelId: trio, sequence: 3, isPublic: false, sent: null },
          ]);
          const addRefresh = addTold[0];
          if (addRefresh?.kind === "NotesRefreshed") {
            assert.deepStrictEqual(
              [...addRefresh.channelsChangedFor].toSorted(),
              [team.ada.user.id, team.grace.user.id, team.linus.user.id].toSorted(),
            );
          }
          const page = yield* expectJson(
            yield* read(team, team.grace, channelMessagesPath(team.workspaceId, trio)),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(
            page.messages.map((message) => [message.sequence, message.text]),
            [
              [1, "hello"],
              [2, "hi"],
              [3, ""],
            ],
          );
          assert.deepStrictEqual(page.messages[2]?.event, {
            _tag: "PeopleAdded",
            people: [{ userId: team.grace.user.id, name: "Grace" }],
            sharedHistory: true,
          });
          assert.strictEqual(page.messages[2]?.author?.name, "Linus");
          // A retry opens the same conversation and tells only the person.
          const retried = yield* expectJson(
            yield* addPeopleRaw(team, team.linus, pair, [team.grace.user.id], "shared"),
            200,
            OpenedConversation,
          );
          assert.deepStrictEqual([retried.conversation.id, retried.created], [trio, false]);
          const retriedTold = takeTold(team);
          assert.deepStrictEqual(
            retriedTold.map((command) => command.kind),
            ["NotesRefreshed"],
          );
          if (retriedTold[0]?.kind === "NotesRefreshed") {
            assert.deepStrictEqual(retriedTold[0].channelsChangedFor, [team.linus.user.id]);
          }

          // Hiding: the answer says only that, and the list leaves it out.
          const hidden = yield* expectJson(
            yield* team.fetch(hideConversationPath(team.workspaceId, pair), {
              method: "POST",
              headers: jsonHeaders(team.ada.token),
            }),
            200,
            ConversationHidden,
          );
          assert.deepStrictEqual(hidden, { _tag: "ConversationHidden" });
          assert.notInclude(yield* conversationIdsOf(team, team.ada), pair);
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "ChannelsChanged",
              userIds: [team.ada.user.id],
              inChannel: null,
              isPublic: false,
            },
          ]);
          assert.include(yield* conversationIdsOf(team, team.linus), pair);
          yield* expectJson(yield* send(team, team.linus, pair, "back"), 200, MessageSent);
          assert.include(yield* conversationIdsOf(team, team.ada), pair);
        }),
      ),
    timeout,
  );

  it.live(
    "give the people picker the people the rule allows, and keep to the guest rule",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const candidatesOf = (session: TestSession) =>
            Effect.gen(function* () {
              const list = yield* expectJson(
                yield* read(team, session, conversationCandidatesPath(team.workspaceId)),
                200,
                ConversationCandidateList,
              );
              return list.people.map((person) => person.name);
            });
          assert.deepStrictEqual(yield* candidatesOf(team.mary), []);
          assert.deepStrictEqual(yield* candidatesOf(team.linus), ["Ada", "Grace"]);

          const refused = yield* startRaw(team, team.linus, [team.mary.user.id]);
          const refusal = yield* expectJson(refused, 403, WorkspaceActionNotAllowed);
          assert.strictEqual(refusal.message, "You can't start a conversation with these people.");
          yield* expectJson(
            yield* startRaw(team, team.mary, [team.linus.user.id]),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* team.fetch(
              findConversationPath(team.workspaceId),
              jsonRequest("POST", team.mary.token, { userIds: [team.linus.user.id] }),
            ),
            403,
            WorkspaceActionNotAllowed,
          );

          yield* shareAChannelWithMary(team);
          assert.deepStrictEqual(yield* candidatesOf(team.mary), ["Ada", "Linus"]);
          assert.deepStrictEqual(yield* candidatesOf(team.linus), ["Ada", "Grace", "Mary"]);
          const pair = yield* start(team, team.mary, [team.linus.user.id]);
          assert.isTrue(pair.created);
          // A group where Grace shares nothing with Mary.
          yield* expectJson(
            yield* addPeopleRaw(
              team,
              team.mary,
              pair.conversation.id,
              [team.grace.user.id],
              "none",
            ),
            403,
            WorkspaceActionNotAllowed,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "open an existing conversation whatever the guest rule says now, and list it as unlisted while hidden",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const withMary = yield* shareAChannelWithMary(team);
          const pair = (yield* start(team, team.mary, [team.linus.user.id])).conversation.id;
          yield* expectJson(yield* send(team, team.mary, pair, "hello"), 200, MessageSent);
          yield* expectJson(
            yield* team.fetch(hideConversationPath(team.workspaceId, pair), {
              method: "POST",
              headers: jsonHeaders(team.linus.token),
            }),
            200,
            ConversationHidden,
          );
          const hidden = yield* listOf(team, team.linus);
          // Out of the list, but reachable: unlisted, in both answers.
          assert.notInclude(
            hidden.conversations.map((entry) => entry.id),
            pair,
          );
          assert.deepStrictEqual(hidden.unlistedConversationIds, [pair]);
          // The DMs list gets it in full, with its last entry; Mary, who did
          // not hide it, lists it as usual, with the same preview.
          const hiddenEntry = hidden.hiddenConversations?.find((entry) => entry.id === pair);
          assert.deepStrictEqual(hiddenEntry?.lastEntryPreview, {
            kind: "message",
            text: "hello",
            authorName: team.mary.user.name,
            isSelf: false,
          });
          const marysList = yield* listOf(team, team.mary);
          assert.deepStrictEqual(marysList.hiddenConversations, []);
          assert.strictEqual(
            marysList.conversations.find((entry) => entry.id === pair)?.lastEntryPreview?.isSelf,
            true,
          );
          const sequences = yield* expectJson(
            yield* read(team, team.linus, channelSequencesPath(team.workspaceId)),
            200,
            ChannelSequences,
          );
          assert.deepStrictEqual(sequences.unlistedConversationIds, [pair]);
          assert.notInclude(
            sequences.channels.map((entry) => entry.channelId),
            pair,
          );
          assert.deepStrictEqual((yield* listOf(team, team.mary)).unlistedConversationIds, []);

          yield* expectJson(
            yield* team.fetch(channelMemberPath(team.workspaceId, withMary, team.mary.user.id), {
              method: "DELETE",
              headers: jsonHeaders(team.ada.token),
            }),
            200,
            Schema.Unknown,
          );
          // Linus still finds, opens and is offered Mary: they have a one-to-one.
          const found = yield* expectJson(
            yield* team.fetch(
              findConversationPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { userIds: [team.mary.user.id] }),
            ),
            200,
            FoundConversation,
          );
          assert.strictEqual(found.conversation?.id, pair);
          const opened = yield* start(team, team.linus, [team.mary.user.id]);
          assert.deepStrictEqual([opened.conversation.id, opened.created], [pair, false]);
          assert.include(yield* conversationIdsOf(team, team.linus), pair);
          const candidates = yield* expectJson(
            yield* read(team, team.linus, conversationCandidatesPath(team.workspaceId)),
            200,
            ConversationCandidateList,
          );
          assert.include(
            candidates.people.map((person) => person.name),
            "Mary",
          );
          // A set with no conversation is refused, and Grace, outside the
          // pair, gets the same refusal as for people who have none.
          for (const [session, userIds] of [
            [team.mary, [team.grace.user.id]],
            [team.grace, [team.mary.user.id]],
            [team.mary, [team.linus.user.id, team.ada.user.id]],
          ] as const) {
            const refusal = yield* expectJson(
              yield* startRaw(team, session, userIds),
              403,
              WorkspaceActionNotAllowed,
            );
            assert.strictEqual(
              refusal.message,
              "You can't start a conversation with these people.",
            );
            yield* expectJson(
              yield* team.fetch(
                findConversationPath(team.workspaceId),
                jsonRequest("POST", session.token, { userIds }),
              ),
              403,
              WorkspaceActionNotAllowed,
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "refuse with the existing answers: an unknown person, a set too large, a history too long, and one's notes",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          for (const userId of [team.eve.user.id, "no-such-user"]) {
            yield* expectJson(yield* startRaw(team, team.ada, [userId]), 404, MemberNotFound);
          }
          // The body bounds the people: nine others is a 400.
          const nine = Array.from({ length: 9 }, (_, index) => `person-${index}`);
          yield* expectJson(yield* startRaw(team, team.ada, nine), 400, InvalidWorkspaceRequest);
          yield* expectJson(
            yield* startRaw(team, team.ada, [team.linus.user.id, team.linus.user.id]),
            400,
            InvalidWorkspaceRequest,
          );

          // Eight others in a conversation of nine, then one more: 403.
          const crowd: Array<TestSession> = [team.grace, team.linus];
          for (let index = 0; index < 6; index += 1) {
            const session = yield* team.signIn(`Crowd${index}`);
            yield* team.add(session, "member");
            crowd.push(session);
          }
          const big = yield* start(
            team,
            team.ada,
            crowd.map((session) => session.user.id),
          );
          assert.strictEqual(big.conversation.people.length, 9);
          const tenth = yield* team.signIn("Tenth");
          yield* team.add(tenth, "member");
          const tooMany = yield* expectJson(
            yield* addPeopleRaw(team, team.ada, big.conversation.id, [tenth.user.id], "none"),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(tooMany.message, "A conversation holds at most 9 people.");

          // A history over the limit.
          const pair = yield* start(team, team.ada, [team.linus.user.id]);
          yield* onDatabase(
            team.database,
            insertMessagesForTests({
              workspaceId: team.workspaceId,
              channelId: pair.conversation.id,
              authorUserId: team.ada.user.id,
              count: conversationHistoryCopyLimit + 1,
            }),
          );
          const tooLong = yield* expectJson(
            yield* addPeopleRaw(
              team,
              team.ada,
              pair.conversation.id,
              [team.grace.user.id],
              "shared",
            ),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(
            tooLong.message,
            "This conversation is too long to share its history. Start without history.",
          );
          yield* expectJson(
            yield* addPeopleRaw(team, team.ada, pair.conversation.id, [team.grace.user.id], "none"),
            200,
            OpenedConversation,
          );

          // One's notes: no people added, never hidden.
          const [notes] = yield* conversationIdsOf(team, team.ada);
          const notesId = notes ?? "";
          const addToNotes = yield* expectJson(
            yield* addPeopleRaw(team, team.ada, notesId, [team.linus.user.id], "none"),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.include(addToNotes.message, "notes");
          const hideNotes = yield* expectJson(
            yield* team.fetch(hideConversationPath(team.workspaceId, notesId), {
              method: "POST",
              headers: jsonHeaders(team.ada.token),
            }),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(hideNotes.message, "Your notes can't be hidden.");
        }),
      ),
    60_000,
  );

  it.live(
    "serialize concurrent starts of one set: one conversation, the same id for everyone",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const people = [team.ada, team.grace, team.linus];
          const starts = Array.from({ length: 9 }, (_, index) => {
            const actor = people[index % people.length] ?? team.ada;
            const others = people
              .filter((session) => session !== actor)
              .map((session) => session.user.id);
            return start(team, actor, index % 2 === 0 ? others : others.toReversed());
          });
          const results = yield* Effect.all(starts, { concurrency: "unbounded" });
          assert.strictEqual(new Set(results.map((result) => result.conversation.id)).size, 1);
          assert.strictEqual(results.filter((result) => result.created).length, 1);
        }),
      ),
    timeout,
  );
});

describe("the first entry of a conversation", () => {
  it.live(
    "tells every person's apps to reload their list, with notes that name it; later entries do not",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const pair = (yield* start(team, team.ada, [team.grace.user.id])).conversation.id;
          takeTold(team);
          const clientMessageId = crypto.randomUUID();
          const first = () =>
            team.fetch(
              channelMessagesPath(team.workspaceId, pair),
              jsonRequest("POST", team.ada.token, { clientMessageId, text: "hello" }),
            );
          yield* expectJson(yield* first(), 200, MessageSent);
          const firstTold = takeTold(team);
          const sentByAda = { authorUserId: team.ada.user.id, inMainList: true, mentions: null };
          assert.deepStrictEqual(firstTold[0], {
            kind: "ChannelMessage",
            channelId: pair,
            sequence: 1,
            isPublic: false,
            sent: sentByAda,
          });
          const refreshed = firstTold[1];
          assert.strictEqual(firstTold.length, 2);
          assert.strictEqual(refreshed?.kind, "NotesRefreshed");
          if (refreshed?.kind === "NotesRefreshed") {
            // Told again with the notes that name it, for an app that had
            // the empty conversation on screen before its note did.
            assert.deepStrictEqual(refreshed.thenMessage, {
              channelId: pair,
              sequence: 1,
              isPublic: false,
              sent: sentByAda,
            });
            // Grace never opened it: her note did not name it until now.
            const everyone = [team.ada.user.id, team.grace.user.id].toSorted();
            assert.deepStrictEqual([...refreshed.channelsChangedFor].toSorted(), everyone);
            assert.deepStrictEqual(
              refreshed.read?.notes.map((note) => note.userId),
              everyone,
            );
            for (const note of refreshed.read?.notes ?? []) {
              assert.include(note.conversationIds, pair);
            }
            assert.deepStrictEqual(refreshed.read?.withoutNote, []);
            assert.isNull(refreshed.inChannel);
          }
          // A retry answered with the saved first message may tell it again.
          yield* expectJson(yield* first(), 200, MessageSent);
          assert.deepStrictEqual(
            takeTold(team).map((command) => command.kind),
            ["ChannelMessage", "NotesRefreshed"],
          );
          // A later entry refreshes no note.
          yield* expectJson(yield* send(team, team.grace, pair, "hi"), 200, MessageSent);
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "ChannelMessage",
              channelId: pair,
              sequence: 2,
              isPublic: false,
              sent: { authorUserId: team.grace.user.id, inMainList: true, mentions: null },
            },
          ]);
          // Nor does a channel's first message.
          const channel = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { name: "fresh", visibility: "public" }),
            ),
            200,
            Channel,
          );
          takeTold(team);
          yield* expectJson(yield* send(team, team.ada, channel.id, "first"), 200, MessageSent);
          assert.deepStrictEqual(
            takeTold(team).map((command) => command.kind),
            ["ChannelMessage"],
          );
        }),
      ),
    timeout,
  );
});

describe("the first entry of a conversation, when the notes cannot be read", () => {
  it.live(
    "still tells the conversation's people, and only them, to reload their list",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const recorded = makeRecordingRooms();
          const realNotes = RoutingNotes.fromDatabase(team.database);
          const fetch = makeTestFetch(authFromBetterAuth(team.betterAuth), {
            workspaces: team.workspaces,
            members: team.members,
            channels: team.channels,
            conversations: team.conversations,
            messages: team.messages,
            routingNotes: RoutingNotes.of({
              ...realNotes,
              forChannel: () => Effect.fail(new WorkspacesUnavailable({ message: "Not now." })),
            }),
            rooms: recorded.rooms,
          });
          const trio = (yield* start(team, team.ada, [team.grace.user.id, team.linus.user.id]))
            .conversation.id;
          yield* expectJson(
            yield* fetch(
              channelMessagesPath(team.workspaceId, trio),
              jsonRequest("POST", team.ada.token, {
                clientMessageId: crypto.randomUUID(),
                text: "hello",
              }),
            ),
            200,
            MessageSent,
          );
          const told = recorded.told.map((entry) => withoutPosition(entry.command));
          assert.deepStrictEqual(told[0], {
            kind: "ChannelMessage",
            channelId: trio,
            sequence: 1,
            isPublic: false,
            sent: { authorUserId: team.ada.user.id, inMainList: true, mentions: null },
          });
          assert.strictEqual(told.length, 2);
          const reload = told[1];
          assert.strictEqual(reload?.kind, "NotesRefreshed");
          if (reload?.kind === "NotesRefreshed") {
            assert.isNull(reload.read);
            assert.deepStrictEqual(
              [...reload.channelsChangedFor].toSorted(),
              [team.ada.user.id, team.grace.user.id, team.linus.user.id].toSorted(),
            );
            assert.isNull(reload.inChannel);
            assert.isFalse(reload.isPublic);
            assert.deepStrictEqual(reload.thenMessage, {
              channelId: trio,
              sequence: 1,
              isPublic: false,
              sent: { authorUserId: team.ada.user.id, inMainList: true, mentions: null },
            });
          }
        }),
      ),
    timeout,
  );
});

describe("a one-to-one with someone who left", () => {
  it.live(
    "refuses new messages, still reads, names them, and a group keeps writing",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const pair = (yield* start(team, team.ada, [team.linus.user.id])).conversation.id;
          const group = (yield* start(team, team.ada, [team.linus.user.id, team.grace.user.id]))
            .conversation.id;
          yield* expectJson(yield* send(team, team.ada, pair, "before"), 200, MessageSent);
          yield* expectJson(
            yield* team.fetch(workspaceMemberPath(team.workspaceId, team.linus.user.id), {
              method: "DELETE",
              headers: jsonHeaders(team.ada.token),
            }),
            200,
            Schema.Unknown,
          );
          const refused = yield* expectJson(
            yield* send(team, team.ada, pair, "after"),
            403,
            ConversationPersonGone,
          );
          assert.strictEqual(refused.message, "This person is no longer in the workspace.");
          const page = yield* expectJson(
            yield* read(team, team.ada, channelMessagesPath(team.workspaceId, pair)),
            200,
            MessagePage,
          );
          assert.strictEqual(page.messages.length, 1);
          yield* expectJson(yield* send(team, team.ada, group, "still here"), 200, MessageSent);
          const listed = (yield* listOf(team, team.ada)).conversations.find(
            (entry) => entry.id === pair,
          );
          assert.deepStrictEqual(
            listed?.people.map((person) => [person.name, person.isInWorkspace]),
            [
              ["Ada", true],
              ["Linus", false],
            ],
          );
          // Linus himself gets the workspace's 404.
          yield* expectJson(
            yield* read(team, team.linus, channelMessagesPath(team.workspaceId, pair)),
            404,
            WorkspaceNotFound,
          );
        }),
      ),
    timeout,
  );
});

/** A request to every route that names one channel, as `channelRoutes.ts` serves them. */
const everyChannelRoute = (
  team: Team,
  channelId: string,
  headers: Record<string, string>,
): ReadonlyArray<readonly [string, RequestInit]> => {
  const withJson = { ...headers, "content-type": "application/json" };
  const target = team.grace.user.id;
  return [
    [
      channelPath(team.workspaceId, channelId),
      { method: "PATCH", headers: withJson, body: JSON.stringify({ name: "renamed" }) },
    ],
    [joinChannelPath(team.workspaceId, channelId), { method: "POST", headers: withJson }],
    [leaveChannelPath(team.workspaceId, channelId), { method: "POST", headers: withJson }],
    [
      channelMembersPath(team.workspaceId, channelId),
      { method: "POST", headers: withJson, body: JSON.stringify({ userId: target }) },
    ],
    [
      channelMemberPath(team.workspaceId, channelId, target),
      { method: "DELETE", headers: withJson },
    ],
  ];
};

/** A request to every route that reads or writes one conversation. */
const everyConversationRoute = (
  team: Team,
  channelId: string,
  headers: Record<string, string>,
): ReadonlyArray<readonly [string, RequestInit]> => {
  const withJson = { ...headers, "content-type": "application/json" };
  return [
    ...everyChannelRoute(team, channelId, headers),
    [channelMembersPath(team.workspaceId, channelId), { headers }],
    [channelMessagesPath(team.workspaceId, channelId), { headers }],
    [
      channelMessagesPath(team.workspaceId, channelId),
      {
        method: "POST",
        headers: withJson,
        body: JSON.stringify({ clientMessageId: crypto.randomUUID(), text: "hi" }),
      },
    ],
    [
      conversationPeoplePath(team.workspaceId, channelId),
      {
        method: "POST",
        headers: withJson,
        body: JSON.stringify({ userIds: [team.grace.user.id], history: "none" }),
      },
    ],
    [hideConversationPath(team.workspaceId, channelId), { method: "POST", headers: withJson }],
  ];
};

describe("what the channel routes answer for a conversation", () => {
  it.live(
    "403 for the channel actions to the people in it, and their reads and sends work",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const pair = (yield* start(team, team.ada, [team.linus.user.id])).conversation.id;
          for (const [path, init] of everyChannelRoute(team, pair, bearer(team.linus.token))) {
            yield* expectJson(yield* team.fetch(path, init), 403, WorkspaceActionNotAllowed);
          }
          yield* expectJson(
            yield* read(team, team.linus, channelMembersPath(team.workspaceId, pair)),
            200,
            ChannelMemberList,
          );
          yield* expectJson(yield* send(team, team.linus, pair, "hello"), 200, MessageSent);
          yield* expectJson(
            yield* read(team, team.linus, channelMessagesPath(team.workspaceId, pair)),
            200,
            MessagePage,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "one 404 to everyone else, owners and admins included, the same as for an id that names nothing",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const pair = (yield* start(team, team.linus, [team.grace.user.id])).conversation.id;
          const general = (yield* listOf(team, team.linus)).channels[0]?.id ?? "";
          const first = yield* read(team, team.ada, channelMembersPath(team.workspaceId, pair));
          const notFoundBody = yield* bodyText(first.clone());
          yield* expectJson(first, 404, ChannelNotFound);
          const unseen: ReadonlyArray<readonly [TestSession, string]> = [
            [team.ada, pair],
            [team.mary, pair],
            [team.ada, crypto.randomUUID()],
            [team.ada, "not-a-uuid"],
          ];
          for (const [session, channelId] of unseen) {
            for (const [path, init] of everyConversationRoute(
              team,
              channelId,
              bearer(session.token),
            )) {
              const response = yield* team.fetch(path, init);
              assert.strictEqual(response.status, 404, `${init.method ?? "GET"} ${path}`);
              assert.strictEqual(yield* bodyText(response), notFoundBody, path);
            }
            // The conversation check comes before the body.
            const invalid = yield* team.fetch(
              conversationPeoplePath(team.workspaceId, channelId),
              jsonRequest("POST", session.token, { nonsense: true }),
            );
            assert.strictEqual(yield* bodyText(invalid), notFoundBody);
          }
          // A channel that is not a conversation is the same answer on the conversation routes.
          for (const path of [
            conversationPeoplePath(team.workspaceId, general),
            hideConversationPath(team.workspaceId, general),
          ]) {
            const response = yield* team.fetch(
              path,
              jsonRequest("POST", team.linus.token, { nonsense: true }),
            );
            assert.strictEqual(response.status, 404, path);
            assert.strictEqual(yield* bodyText(response), notFoundBody, path);
          }
          // Someone outside the workspace gets the workspaces' 404 first, whatever the body.
          const outside = yield* startRaw(team, team.eve, [team.linus.user.id]);
          yield* expectJson(outside, 404, WorkspaceNotFound);
          yield* expectJson(
            yield* team.fetch(
              conversationsPath(team.workspaceId),
              jsonRequest("POST", team.eve.token, { nonsense: true }),
            ),
            404,
            WorkspaceNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "never list a conversation as a channel, and the send body cannot forge a history line",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const pair = (yield* start(team, team.ada, [team.linus.user.id])).conversation.id;
          for (const session of [team.ada, team.grace, team.linus]) {
            const list = yield* listOf(team, session);
            assert.notInclude(
              list.channels.map((channel) => channel.id),
              pair,
            );
          }
          const forged = yield* expectJson(
            yield* team.fetch(
              channelMessagesPath(team.workspaceId, pair),
              jsonRequest("POST", team.ada.token, {
                clientMessageId: crypto.randomUUID(),
                text: "just text",
                kind: "people-added",
                event: { _tag: "PeopleAdded", people: [], sharedHistory: true },
              }),
            ),
            200,
            MessageSent,
          );
          assert.isNull(forged.message.event);
          assert.strictEqual(forged.message.text, "just text");
          const page = yield* expectJson(
            yield* read(team, team.linus, channelMessagesPath(team.workspaceId, pair)),
            200,
            MessagePage,
          );
          assert.isNull(page.messages[0]?.event ?? null);
        }),
      ),
    timeout,
  );

  it.live(
    "need the JSON content type on the conversation writes",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const pair = (yield* start(team, team.ada, [team.linus.user.id])).conversation.id;
          const formHeaders = {
            ...bearer(team.ada.token),
            "content-type": "application/x-www-form-urlencoded",
          };
          for (const [path, body] of [
            [conversationsPath(team.workspaceId), "userIds="],
            [findConversationPath(team.workspaceId), "userIds="],
            [conversationPeoplePath(team.workspaceId, pair), "userIds=x"],
            [hideConversationPath(team.workspaceId, pair), ""],
          ] as const) {
            yield* expectJson(
              yield* team.fetch(path, { method: "POST", headers: formHeaders, body }),
              400,
              InvalidWorkspaceRequest,
            );
          }
          assert.include(yield* conversationIdsOf(team, team.ada), pair);
        }),
      ),
    timeout,
  );
});

/** A request to every conversation route, with valid bodies. */
const everyRoute = (
  workspaceId: string,
  channelId: string,
): ReadonlyArray<readonly [string, RequestInit]> => {
  const withJson = { "content-type": "application/json" };
  return [
    [conversationCandidatesPath(workspaceId), {}],
    [
      findConversationPath(workspaceId),
      { method: "POST", headers: withJson, body: JSON.stringify({ userIds: [] }) },
    ],
    [
      conversationsPath(workspaceId),
      { method: "POST", headers: withJson, body: JSON.stringify({ userIds: [] }) },
    ],
    [
      conversationPeoplePath(workspaceId, channelId),
      {
        method: "POST",
        headers: withJson,
        body: JSON.stringify({ userIds: ["user-2"], history: "none" }),
      },
    ],
    [hideConversationPath(workspaceId, channelId), { method: "POST", headers: withJson }],
  ];
};

describe("the conversation routes on a server without a database", () => {
  it.effect("answer 503: SignInUnavailable first, then WorkspacesUnavailable", () =>
    Effect.gen(function* () {
      for (const [path, init] of everyRoute(crypto.randomUUID(), crypto.randomUUID())) {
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

  it.live(
    "answer 401 without credentials",
    () =>
      Effect.gen(function* () {
        const { fetch } = yield* makeSignInServer;
        for (const [path, init] of everyRoute(crypto.randomUUID(), crypto.randomUUID())) {
          yield* expectJson(yield* fetch(path, init), 401, NotSignedIn);
        }
      }),
    timeout,
  );
});

describe("paths and methods the conversation routes do not serve", () => {
  it.effect("answer 404, signed in or not", () =>
    Effect.gen(function* () {
      const id = crypto.randomUUID();
      const channelId = crypto.randomUUID();
      const unserved: ReadonlyArray<readonly [string, string]> = [
        ["GET", conversationsPath(id)],
        ["DELETE", conversationsPath(id)],
        ["GET", findConversationPath(id)],
        ["POST", `${conversationsPath(id)}/${channelId}`],
        ["GET", conversationPeoplePath(id, channelId)],
        ["GET", hideConversationPath(id, channelId)],
        ["POST", `${hideConversationPath(id, channelId)}/now`],
        ["POST", `${conversationsPath(id)}/${channelId}/other`],
        ["POST", conversationCandidatesPath(id)],
        ["GET", `${conversationCandidatesPath(id)}/x`],
        ["POST", `${conversationsPath(id)}/`],
      ];
      for (const auth of [fakeSignedInAuth, Auth.unavailable]) {
        const fetch = makeTestFetch(auth);
        for (const [method, path] of unserved) {
          const response = yield* fetch(path, {
            method,
            headers: { "content-type": "application/json" },
            ...(method === "GET" ? {} : { body: "{}" }),
          });
          assert.strictEqual(response.status, 404, `${method} ${path}`);
        }
      }
    }),
  );
});
