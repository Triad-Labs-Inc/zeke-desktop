import type { AgentChannel, AgentWorkspace, ChannelAccess, SentMessage } from "@zeke/db";
import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import { type Context, Effect } from "effect";
import { readLinkPreviewsLater } from "./linkPreviewRoutes.ts";
import type { LinkPreviews } from "./LinkPreviews.ts";
import { type AgentMessageToSend, type AgentSendFailure, Messages } from "./Messages.ts";
import { Push } from "./Push.ts";
import { Rooms } from "./Rooms.ts";
import type { RoutingNotes } from "./RoutingNotes.ts";
import { Slack } from "./Slack.ts";
import { tellMessageSent, tellSlackChangedAfter } from "./tellRooms.ts";
import type { Workspaces } from "./Workspaces.ts";

/**
 * What goes with saving a message, whoever sends it: the app
 * (`messageRoutes.ts`) or a connected agent.
 */

/** Who is online, asked of the room only where `<!here>` counts. */
export const onlineForHere = (access: ChannelAccess, text: string) =>
  Effect.gen(function* () {
    return access.kind === "channel" && mentionClaimsOf(text).here
      ? yield* (yield* Rooms).onlineUsers(access.workspaceId)
      : [];
  });

/**
 * Hands the job a write just saved, in a channel synced with Slack, to the
 * live queue, which posts it as its author (`slack/slackOutbound.ts`).
 * Never fails: a job not sent waits for the hourly sweep.
 */
export const sendToSlack = (jobId: string | undefined) =>
  jobId === undefined
    ? Effect.void
    : Effect.gen(function* () {
        yield* (yield* Slack).sendToSlack([jobId]);
      });

/** Everyone and everything that hears of a message once it is saved. Never fails. */
export const afterMessageSent = (access: ChannelAccess, sent: SentMessage) =>
  Effect.gen(function* () {
    yield* tellMessageSent(access, sent);
    yield* (yield* Push).messageSent(access, sent);
    yield* sendToSlack(sent.slackJobId);
    if (sent.slackJobId !== undefined) {
      // In a channel auto-sync made, this may end its Undo (the tab's `canUndo`).
      yield* tellSlackChangedAfter((yield* Slack).zekeWroteIn(access));
    }
    yield* readLinkPreviewsLater(access, sent.message);
  });

export type SendAsAgent = (
  workspace: AgentWorkspace,
  channel: AgentChannel,
  input: Omit<AgentMessageToSend, "onlineUserIds">,
) => Effect.Effect<SentMessage, AgentSendFailure>;

/**
 * A connected agent's send. Its call can end at any moment; once the message
 * may be saved, that no longer stops the rest, or it would be in the channel
 * with nobody told.
 */
export const makeSendAsAgent =
  (
    services: Context.Context<
      Messages | Rooms | Push | Slack | LinkPreviews | RoutingNotes | Workspaces
    >,
  ): SendAsAgent =>
  (workspace, channel, input) =>
    Effect.gen(function* () {
      const { access } = channel;
      const onlineUserIds = yield* onlineForHere(access, input.text);
      return yield* Effect.uninterruptible(
        (yield* Messages)
          .sendAsAgent(workspace, channel, { ...input, onlineUserIds })
          .pipe(Effect.tap((sent) => afterMessageSent(access, sent))),
      );
    }).pipe(Effect.provide(services));
