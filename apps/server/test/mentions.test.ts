import { assert, describe, it } from "@effect/vitest";
import {
  ChannelList,
  channelMessagesPath,
  ChannelSequences,
  channelSequencesPath,
  conversationsPath,
  InvalidWorkspaceRequest,
  MessagePage,
  messagesBeforePath,
  MessageSent,
  OpenedConversation,
  workspaceChannelsPath,
} from "@zeke/shared";
import { channelToken, hereToken, personToken } from "@zeke/shared/mentionTokens";
import { Effect } from "effect";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, expectJson, jsonRequest, type Team, timeout, withTeam } from "./testRoutes.ts";
import { withoutPosition } from "./testRooms.ts";

/**
 * Mentions through the message routes, against the real local Postgres
 * with real Better Auth sessions (see `testRoutes.ts`). The team: Ada owns
 * it, Grace is an admin, Linus a member (the three of them in general),
 * Mary a guest, and Eve is outside it.
 */

const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.linus.token),
    });
    const list = yield* expectJson(response, 200, ChannelList);
    return list.channels[0]?.id ?? "";
  });

const post = (team: Team, session: TestSession, channelId: string, text: string) =>
  team.fetch(
    channelMessagesPath(team.workspaceId, channelId),
    jsonRequest("POST", session.token, { clientMessageId: crypto.randomUUID(), text }),
  );

const send = (team: Team, session: TestSession, channelId: string, text: string) =>
  Effect.flatMap(post(team, session, channelId, text), (response) =>
    expectJson(response, 200, MessageSent),
  );

const mentionCountOf = (team: Team, session: TestSession, channelId: string) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(channelSequencesPath(team.workspaceId), {
      headers: bearer(session.token),
    });
    const answer = yield* expectJson(response, 200, ChannelSequences);
    return answer.channels.find((channel) => channel.channelId === channelId)?.mentionCount;
  });

/** What the routes told the rooms since the last call, emptied. */
const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => withoutPosition(entry.command));

describe("sending mentions", () => {
  it.live(
    "answers what the message mentions, tells the room who got a mention, and counts it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          takeTold(team);
          const text = `hi ${personToken(team.grace.user.id)} and ${personToken(team.eve.user.id)}`;
          const sent = yield* send(team, team.ada, generalId, text);
          assert.strictEqual(sent.message.text, text);
          assert.deepStrictEqual(sent.message.mentions, {
            people: [{ userId: team.grace.user.id, name: "Grace" }],
            channel: false,
            here: false,
          });
          // The author is not mentioned by her own message.
          assert.isFalse(sent.message.mentionsReader);
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "ChannelMessage",
              channelId: generalId,
              sequence: 1,
              isPublic: true,
              sent: {
                authorUserId: team.ada.user.id,
                inMainList: true,
                mentions: { userIds: [team.grace.user.id], channel: false, here: false },
              },
            },
          ]);
          // Nobody asked the room who is online: there is no <!here>.
          assert.deepStrictEqual(team.recordedRooms.onlineAsks, []);
          assert.strictEqual(yield* mentionCountOf(team, team.grace, generalId), 1);
          assert.strictEqual(yield* mentionCountOf(team, team.linus, generalId), 0);
          // Grace reads that she is mentioned.
          const page = yield* expectJson(
            yield* team.fetch(messagesBeforePath(team.workspaceId, generalId), {
              headers: bearer(team.grace.token),
            }),
            200,
            MessagePage,
          );
          assert.isTrue(page.messages[0]?.mentionsReader);
        }),
      ),
    timeout,
  );

  it.live(
    "asks the room who is online for <!here> in a channel only, and counts it for them",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          team.recordedRooms.online.push(team.linus.user.id, team.mary.user.id);
          takeTold(team);
          const sent = yield* send(team, team.ada, generalId, `${hereToken} standup`);
          assert.deepStrictEqual(team.recordedRooms.onlineAsks, [team.workspaceId]);
          assert.isTrue(sent.message.mentions?.here);
          const [told] = takeTold(team);
          assert.deepStrictEqual(told?.kind === "ChannelMessage" ? told.sent?.mentions : null, {
            userIds: [],
            channel: false,
            here: true,
          });
          // Mary is online but not in general.
          assert.strictEqual(yield* mentionCountOf(team, team.linus, generalId), 1);
          assert.strictEqual(yield* mentionCountOf(team, team.grace, generalId), 0);

          yield* send(team, team.ada, generalId, `${channelToken} release`);
          assert.strictEqual(yield* mentionCountOf(team, team.grace, generalId), 1);

          // In a conversation neither broadcast counts, and the room is not asked.
          const opened = yield* expectJson(
            yield* team.fetch(
              conversationsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { userIds: [team.linus.user.id] }),
            ),
            200,
            OpenedConversation,
          );
          const inPair = yield* send(
            team,
            team.ada,
            opened.conversation.id,
            `${hereToken} ${channelToken}`,
          );
          assert.isNull(inPair.message.mentions);
          assert.deepStrictEqual(team.recordedRooms.onlineAsks, [team.workspaceId]);
        }),
      ),
    timeout,
  );

  it.live(
    "counts no token in code or after a backslash, and asks no room for such a <!here>",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          for (const text of [
            `\`${hereToken}\``,
            `\`\`\`\n${channelToken}\n\`\`\``,
            `\\${hereToken} \\${personToken(team.grace.user.id)}`,
          ]) {
            const sent = yield* send(team, team.ada, generalId, text);
            assert.isNull(sent.message.mentions, text);
          }
          assert.deepStrictEqual(team.recordedRooms.onlineAsks, []);
          assert.strictEqual(yield* mentionCountOf(team, team.grace, generalId), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses more than 50 people with the invalid-request answer, never repeating the text",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          takeTold(team);
          const text = Array.from({ length: 51 }, (_, index) => personToken(`person${index}`)).join(
            " ",
          );
          const refused = yield* expectJson(
            yield* post(team, team.ada, generalId, text),
            400,
            InvalidWorkspaceRequest,
          );
          assert.strictEqual(refused.message, "A message mentions at most 50 people.");
          assert.deepStrictEqual(takeTold(team), []);
        }),
      ),
    timeout,
  );
});
