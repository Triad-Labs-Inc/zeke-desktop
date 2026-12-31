import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import { maxMentionedPeople } from "@zeke/shared/mentionTokens";
import {
  formatCharacterCount,
  messageMaxLength,
  messageTextProblem,
} from "@zeke/shared/messageText";
import { studioLinkSource } from "@zeke/shared/studioLinks";
import { Effect } from "effect";
import { z } from "zod";
import { defineAgentTool, givenText, refuseCall } from "../agentTool.ts";
import { channelOf, dmOf } from "./listChannels.ts";

/**
 * Control characters, and the marks that turn around the text after them:
 * nobody types them, and they can make a message read as something else. The
 * marks that only place a neighbour (U+200E, U+200F, U+061C) stay: Arabic and
 * Hebrew are written with them.
 */
const unwanted =
  // oxlint-disable-next-line no-control-regex -- these are what it refuses
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u;

const studioLink = new RegExp(studioLinkSource, "iu");

/** Why `text` can't be sent anywhere, for the agent. */
const problemOf = (text: string): string | undefined => {
  const problem = messageTextProblem(text);
  if (problem === "empty") {
    return "`text` has no words in it.";
  }
  if (problem === "too-long") {
    return `A message has at most ${formatCharacterCount(messageMaxLength)} characters. Shorten it.`;
  }
  if (problem !== undefined || unwanted.test(text)) {
    return "`text` holds control characters or marks that change the direction of text. Take them out.";
  }
  if (studioLink.test(text)) {
    return "A `zeke-desktop:` link opens only on one computer. Link a doc by its `url`, and name anything else in words.";
  }
  return undefined;
};

export const sendMessage = defineAgentTool({
  name: "send_message",
  title: "Send a message",
  description:
    "Post a message in a channel the person is in, or in a DM they opened to you. It is posted at once as the person, with a line that says you sent it, and others are notified. You can't edit or delete it, so when you are not sure of the words or the place, show them to the person first. Where `anotherCompanyReadsIt`, people outside the company read it too. Give `thread` to reply in a thread.",
  needs: "send",
  // `callId` may be left out, so the same call twice can be two messages.
  hints: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
  names: { channel: "required" },
  input: {
    text: givenText(100_000).describe(
      `The message, in Markdown as people type it: **bold**, _italics_, lists, links and code. At most ${formatCharacterCount(messageMaxLength)} characters, or about 4,000 where the channel is also in Slack. Mention someone with <@ID>, with their ID from list_members.`,
    ),
    thread: givenText(100)
      .optional()
      .describe("To reply in a thread: the ID of the message it starts with."),
    notifyEveryone: z
      .boolean()
      .optional()
      .describe(
        "Must be true when `text` has <!channel> (everyone in the channel) or <!here> (those online). Only when the person asked you to notify everyone.",
      ),
  },
  run: ({ workspace, reads, channel: reached, send }, { text: given, thread, notifyEveryone }) =>
    Effect.gen(function* () {
      const text = given.replace(/\r\n?/gu, "\n");
      const problem = problemOf(text);
      if (problem !== undefined) {
        return yield* refuseCall(`Not sent. ${problem}`);
      }
      const claims = mentionClaimsOf(text);
      if (claims.userIds.length > maxMentionedPeople) {
        return yield* refuseCall(
          `Not sent. A message mentions at most ${maxMentionedPeople} people.`,
        );
      }
      if ((claims.channel || claims.here) && notifyEveryone !== true) {
        return yield* refuseCall(
          "Not sent. <!channel> and <!here> notify many people at once. If the person asked for that, call again with `notifyEveryone` true. If not, take them out.",
        );
      }
      const { channel } = reached;
      // All that is read comes before the send: nothing may fail after it.
      const [names, listed] = yield* Effect.all(
        [
          reads.names(workspace, claims.userIds),
          channel.kind === "channel" ? reads.channels(workspace) : Effect.undefined,
        ],
        { concurrency: 2 },
      );
      if (claims.userIds.some((id) => !names.has(id))) {
        return yield* refuseCall(
          "Not sent. `text` mentions someone who is not in this workspace, or whom the person can't see. list_members gives the IDs you can mention.",
        );
      }
      const inList = listed?.channels.find(({ id }) => id === reached.place.id);
      const to =
        channel.kind === "conversation"
          ? dmOf(channel.conversation, workspace.member.userId)
          : inList === undefined
            ? reached.place
            : channelOf(inList);

      const { message, alreadySent, mentioned } = yield* send(reached, { text, thread });
      const inThread = message.reply?.parentMessageId;
      if (alreadySent) {
        // What the person changed since can't be compared any more. Of a deleted
        // message nothing can, not even its thread.
        const isAnother =
          message.deletedAt === null &&
          (inThread !== thread?.toLowerCase() ||
            (message.editedAt === null && message.text !== text));
        if (isAnother) {
          return yield* refuseCall(
            "Not sent. You gave this `callId` to another message here before. Give each message a new one.",
          );
        }
      }
      const reachedByName = new Set(mentioned?.userIds);
      const namesOf = (ids: ReadonlyArray<string>) => ids.map((id) => names.get(id) ?? "someone");
      const others = claims.userIds.filter((id) => id !== workspace.member.userId);
      const missed = others.filter((id) => !reachedByName.has(id));
      return {
        to,
        messageId: message.id,
        ...(inThread === undefined ? {} : { thread: inThread }),
        ...(alreadySent
          ? {
              alreadySent: true,
              hint:
                message.deletedAt === null
                  ? "This message was sent by an earlier call with the same `callId`. Nothing new was posted."
                  : "This message was sent by an earlier call with the same `callId`, and has been deleted since. Nothing new was posted.",
            }
          : {
              // As in `notificationRules.ts`: a reply in a thread only by its mentions.
              ...(channel.kind === "conversation" && channel.conversation.isNotes
                ? { notifies: "Nobody: these are the person's own notes." }
                : channel.kind === "conversation" && inThread === undefined
                  ? { notifies: "Everyone else in this DM." }
                  : { mentionNotifies: namesOf([...reachedByName]) }),
              ...(mentioned?.channel === true ? { notifiesEveryoneInChannel: true } : {}),
              ...(mentioned?.here === true ? { notifiesEveryoneOnline: true } : {}),
              ...(missed.length === 0 ? {} : { mentionedButNotInChannel: namesOf(missed) }),
            }),
      };
    }),
});
