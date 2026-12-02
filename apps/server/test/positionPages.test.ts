import { assert, describe, it } from "@effect/vitest";
import {
  ChannelList,
  channelMessagesPath,
  ChannelSequences,
  channelSequencesPath,
  InvalidWorkspaceRequest,
  MessageChanges,
  MessageDeleted,
  MessageEdited,
  MessagePage,
  MessageReactionChanged,
  messageReactionPath,
  messagesAfterPath,
  messagesBeforePath,
  messagesByPositionPath,
  messagesChangedAfterPath,
  MessageSent,
  messagePath,
  sendMessagePath,
  ThreadPage,
  threadRepliesPath,
  workspaceChannelsPath,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import type { TestSession } from "./testBetterAuth.ts";
import {
  assertNothingByPosition,
  bearer,
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  type Team,
  timeout,
  withoutPositions,
  withTeam,
} from "./testRoutes.ts";

/**
 * The message routes by position (`positions=1`, `beforePosition`,
 * `afterPosition`) against the real local Postgres: what they accept, what
 * they answer, and that every answer by sequence (the desktop 0.1.6's) is
 * exactly what it was. A Slack link's line is `slackHistory.test.ts`'s.
 * The team: Ada owns it, Linus is a member.
 */

/** The id of the team's "general" channel. */
const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.linus.token),
    });
    return (yield* expectJson(response, 200, ChannelList)).channels[0]?.id ?? "";
  });

/** Sends `body` as `session` to `path`, answering the response. */
const post = (team: Team, session: TestSession, path: string, body: Record<string, unknown>) =>
  team.fetch(
    path,
    jsonRequest("POST", session.token, { clientMessageId: crypto.randomUUID(), ...body }),
  );

/** `GET` `path` as Linus. */
const get = (team: Team, path: string) => team.fetch(path, { headers: bearer(team.linus.token) });

describe("the message routes by position", () => {
  it.live(
    "refuse a position beside a sequence, a positions other than 1, two positions and anything else; take each page by position",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const base = channelMessagesPath(team.workspaceId, generalId);
          const sent = yield* expectJson(
            yield* post(team, team.linus, base, { text: "a parent" }),
            200,
            MessageSent,
          );
          const replies = `${base}/${sent.message.id}/replies`;
          for (const query of [
            "positions=2",
            "positions=true",
            "positions=1&positions=1",
            "positions=1&before=1",
            "positions=1&after=0",
            "beforePosition=1&before=1",
            "afterPosition=0&after=0",
            "beforePosition=1&afterPosition=0",
            "beforePosition=0",
            "beforePosition=-1",
            "afterPosition=1.5",
            "beforePosition=1&changedAfter=0",
            "afterPosition=0&changedAfter=0",
            "positions=1&limit=0",
            "positions=1&limit=101",
            "positions=1&sequence=1",
          ]) {
            yield* expectJson(yield* get(team, `${base}?${query}`), 400, InvalidWorkspaceRequest);
          }
          for (const query of ["positions=1&after=0", "positions=2", "beforePosition=1"]) {
            yield* expectJson(
              yield* get(team, `${replies}?${query}`),
              400,
              InvalidWorkspaceRequest,
            );
          }
          for (const query of ["positions=2", "positions=1&positions=1", "after=0"]) {
            yield* expectJson(
              yield* get(team, `${channelSequencesPath(team.workspaceId)}?${query}`),
              400,
              InvalidWorkspaceRequest,
            );
          }
          for (const query of [
            "positions=1",
            "positions=1&limit=100",
            "beforePosition=1",
            "positions=1&beforePosition=1",
            "afterPosition=0",
            "positions=1&afterPosition=0&limit=1",
          ]) {
            yield* expectJson(yield* get(team, `${base}?${query}`), 200, MessagePage);
          }
          yield* expectJson(
            yield* get(team, `${base}?changedAfter=0&positions=1`),
            200,
            MessageChanges,
          );
          // A thread by position keeps its sequence cursor.
          yield* expectJson(
            yield* get(team, `${replies}?positions=1&before=5&limit=3`),
            200,
            ThreadPage,
          );
          yield* expectJson(
            yield* get(team, channelSequencesPath(team.workspaceId, { positions: true })),
            200,
            ChannelSequences,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "pages, threads, changes, channel-sequences and a send by sequence answer exactly what they did; by position the same with positions, in the same order",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const base = channelMessagesPath(team.workspaceId, generalId);
          const parent = yield* expectJson(
            yield* post(team, team.ada, base, { text: "the parent" }),
            200,
            MessageSent,
          );
          yield* post(team, team.linus, base, {
            text: "a plain reply",
            parentMessageId: parent.message.id,
          });
          yield* post(team, team.linus, base, {
            text: "in the channel too",
            parentMessageId: parent.message.id,
            alsoInChannel: true,
          });
          const edited = yield* expectJson(
            yield* post(team, team.ada, base, { text: "to edit" }),
            200,
            MessageSent,
          );
          const edit = yield* team.fetch(
            messagePath(team.workspaceId, generalId, edited.message.id),
            jsonRequest("PATCH", team.ada.token, { text: "edited" }),
          );
          assert.strictEqual(edit.status, 200);
          yield* post(team, team.ada, base, { text: "last" });

          const pairs = [
            [
              messagesBeforePath(team.workspaceId, generalId),
              messagesByPositionPath(team.workspaceId, generalId),
            ],
            [
              messagesAfterPath(team.workspaceId, generalId, { after: 0 }),
              messagesByPositionPath(team.workspaceId, generalId, { afterPosition: 0 }),
            ],
            [
              threadRepliesPath(team.workspaceId, generalId, parent.message.id),
              threadRepliesPath(team.workspaceId, generalId, parent.message.id, {
                positions: true,
              }),
            ],
            [
              messagesChangedAfterPath(team.workspaceId, generalId, { changedAfter: 0 }),
              messagesChangedAfterPath(team.workspaceId, generalId, {
                changedAfter: 0,
                positions: true,
              }),
            ],
            [
              channelSequencesPath(team.workspaceId),
              channelSequencesPath(team.workspaceId, { positions: true }),
            ],
          ] as const;
          for (const [bySequence, byPosition] of pairs) {
            const sequenceBody = yield* bodyText(yield* get(team, bySequence));
            const positionBody = yield* bodyText(yield* get(team, byPosition));
            assertNothingByPosition(sequenceBody);
            assert.match(positionBody, /"(position|latestPosition)"/);
            // With no copied history the two orders are one: the answer by
            // position is the answer by sequence with its positions added.
            assert.deepStrictEqual(
              withoutPositions(JSON.parse(positionBody)),
              JSON.parse(sequenceBody),
            );
          }
          const byPosition = yield* expectJson(
            yield* get(team, messagesByPositionPath(team.workspaceId, generalId)),
            200,
            MessagePage,
          );
          assert.isTrue(byPosition.messages.every((message) => message.position !== undefined));
          assert.strictEqual(byPosition.latestPosition, byPosition.messages.at(-1)?.position);
          const alsoInChannel = byPosition.messages.find(
            (message) => message.text === "in the channel too",
          );
          assert.strictEqual(
            alsoInChannel?.reply?.parentPosition,
            byPosition.messages[0]?.position,
          );
          const sequences = yield* expectJson(
            yield* get(team, channelSequencesPath(team.workspaceId, { positions: true })),
            200,
            ChannelSequences,
          );
          assert.strictEqual(
            sequences.channels.find((channel) => channel.channelId === generalId)?.latestPosition,
            byPosition.latestPosition,
          );
          // A send by sequence answers as before.
          const answer = yield* bodyText(yield* post(team, team.ada, base, { text: "plain" }));
          assertNothingByPosition(answer);
        }),
      ),
    timeout,
  );

  it.live(
    "a send by position answers the message's position and the channel's largest, its retry too, and its notice carries it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const path = sendMessagePath(team.workspaceId, generalId, { positions: true });
          const clientMessageId = crypto.randomUUID();
          team.recordedRooms.told.splice(0);
          const sent = yield* expectJson(
            yield* post(team, team.linus, path, { clientMessageId, text: "by position" }),
            200,
            MessageSent,
          );
          assert.isDefined(sent.message.position);
          assert.strictEqual((sent.message.position ?? 0) % 2, 1);
          assert.strictEqual(sent.latestPosition, sent.message.position);
          const [told] = team.recordedRooms.told.map((entry) => entry.command);
          assert.strictEqual(told?.kind, "ChannelMessage");
          if (told?.kind === "ChannelMessage") {
            assert.strictEqual(told.position, sent.message.position);
            assert.strictEqual(told.sequence, sent.latestSequence);
          }
          yield* post(team, team.ada, channelMessagesPath(team.workspaceId, generalId), {
            text: "after it",
          });
          const retry = yield* expectJson(
            yield* post(team, team.linus, path, { clientMessageId, text: "by position" }),
            200,
            MessageSent,
          );
          assert.strictEqual(retry.message.position, sent.message.position);
          assert.isAbove(retry.latestPosition ?? 0, sent.message.position ?? 0);
        }),
      ),
    timeout,
  );

  it.live(
    "an edit, a delete and a reaction answer by sequence exactly as before; with positions=1 their messages carry position and a reply's parentPosition; any other query is refused",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sendPath = sendMessagePath(team.workspaceId, generalId, { positions: true });
          const parent = yield* expectJson(
            yield* post(team, team.ada, sendPath, { text: "the parent" }),
            200,
            MessageSent,
          );
          const reply = yield* expectJson(
            yield* post(team, team.linus, sendPath, {
              text: "a reply",
              parentMessageId: parent.message.id,
            }),
            200,
            MessageSent,
          );
          const parentPosition = parent.message.position;
          const replyPosition = reply.message.position;
          assert.isDefined(parentPosition);
          assert.isDefined(replyPosition);
          const replyPath = (positions: boolean) =>
            messagePath(team.workspaceId, generalId, reply.message.id, { positions });
          const reactionPath = (positions: boolean) =>
            messageReactionPath(team.workspaceId, generalId, reply.message.id, "👍", {
              positions,
            });
          const edit = (path: string, text = "edited") =>
            team.fetch(path, jsonRequest("PATCH", team.linus.token, { text }));
          const withoutBody = (method: string, path: string) =>
            team.fetch(path, { method, headers: jsonHeaders(team.linus.token) });

          // Refused as a page refuses it, before anything changes.
          for (const query of [
            "positions=2",
            "positions=true",
            "positions=1&positions=1",
            "positions=1&limit=1",
            "beforePosition=1",
            "before=1",
          ]) {
            yield* expectJson(
              yield* edit(`${replyPath(false)}?${query}`, "refused"),
              400,
              InvalidWorkspaceRequest,
            );
            yield* expectJson(
              yield* withoutBody("DELETE", `${replyPath(false)}?${query}`),
              400,
              InvalidWorkspaceRequest,
            );
            for (const method of ["PUT", "DELETE"]) {
              yield* expectJson(
                yield* withoutBody(method, `${reactionPath(false)}?${query}`),
                400,
                InvalidWorkspaceRequest,
              );
            }
          }
          const thread = yield* expectJson(
            yield* get(team, threadRepliesPath(team.workspaceId, generalId, parent.message.id)),
            200,
            ThreadPage,
          );
          const unchanged = thread.replies.find((message) => message.id === reply.message.id);
          assert.strictEqual(unchanged?.text, "a reply");
          assert.isNull(unchanged?.editedAt);
          assert.deepStrictEqual(unchanged?.reactions, []);

          // An edit: by sequence as before; the same edit again by position
          // changes nothing and answers the same message with its positions.
          const editedBySequence = yield* bodyText(yield* edit(replyPath(false)));
          assertNothingByPosition(editedBySequence);
          const editedByPosition = yield* bodyText(yield* edit(replyPath(true)));
          assert.deepStrictEqual(
            withoutPositions(JSON.parse(editedByPosition)),
            JSON.parse(editedBySequence),
          );
          const edited = yield* Schema.decodeUnknownEffect(MessageEdited)(
            JSON.parse(editedByPosition),
          );
          assert.strictEqual(edited.message.text, "edited");
          assert.strictEqual(edited.message.position, replyPosition);
          assert.strictEqual(edited.message.reply?.parentPosition, parentPosition);

          // A reaction: added by sequence as before, added again by position
          // (it changes nothing) the same with positions; taken back by
          // position with them.
          const addedBySequence = yield* bodyText(yield* withoutBody("PUT", reactionPath(false)));
          assertNothingByPosition(addedBySequence);
          const addedByPosition = yield* bodyText(yield* withoutBody("PUT", reactionPath(true)));
          assert.deepStrictEqual(
            withoutPositions(JSON.parse(addedByPosition)),
            JSON.parse(addedBySequence),
          );
          const taken = yield* expectJson(
            yield* withoutBody("DELETE", reactionPath(true)),
            200,
            MessageReactionChanged,
          );
          assert.deepStrictEqual(taken.message.reactions, []);
          assert.strictEqual(taken.message.position, replyPosition);
          assert.strictEqual(taken.message.reply?.parentPosition, parentPosition);
          const takenAgain = yield* bodyText(yield* withoutBody("DELETE", reactionPath(false)));
          assertNothingByPosition(takenAgain);
          const onParent = yield* expectJson(
            yield* withoutBody(
              "PUT",
              messageReactionPath(team.workspaceId, generalId, parent.message.id, "👍", {
                positions: true,
              }),
            ),
            200,
            MessageReactionChanged,
          );
          assert.strictEqual(onParent.message.position, parentPosition);
          assert.isNull(onParent.message.reply);

          // A delete by position: the reply with its position, then its
          // parent with its own. A deleted reply reads with `reply: null`,
          // so it has no parentPosition.
          const deleted = yield* expectJson(
            yield* withoutBody("DELETE", replyPath(true)),
            200,
            MessageDeleted,
          );
          assert.deepStrictEqual(
            deleted.messages.map((message) => [message.id, message.position]),
            [
              [reply.message.id, replyPosition],
              [parent.message.id, parentPosition],
            ],
          );
          assert.isNull(deleted.messages[0]?.reply);

          // A delete by sequence, of a second reply, as before.
          const second = yield* expectJson(
            yield* post(team, team.linus, sendPath, {
              text: "a second reply",
              parentMessageId: parent.message.id,
            }),
            200,
            MessageSent,
          );
          const deletedBySequence = yield* withoutBody(
            "DELETE",
            messagePath(team.workspaceId, generalId, second.message.id),
          );
          assert.strictEqual(deletedBySequence.status, 200);
          const deletedBody = yield* bodyText(deletedBySequence);
          assertNothingByPosition(deletedBody);
          const decoded = yield* Schema.decodeUnknownEffect(MessageDeleted)(
            JSON.parse(deletedBody),
          );
          assert.deepStrictEqual(
            decoded.messages.map((message) => message.id),
            [second.message.id, parent.message.id],
          );
        }),
      ),
    timeout,
  );
});
