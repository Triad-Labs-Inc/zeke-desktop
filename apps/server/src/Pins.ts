import {
  type ChannelAccess,
  type Database,
  listPinnedMessages,
  type PinChange,
  type PinnedMessagesPage,
  type PinnedMessagesQuery,
  pinMessage,
  unpinMessage,
} from "@zeke/db";
import {
  ChannelArchived,
  type ChannelNotFound,
  MessageNotFound,
  MessageNotPinnable,
  messageNotPinnableRefusal,
  PinLimitReached,
  pinJoinFirstRefusal,
  pinLimitRefusal,
  archivedChannelRefusal,
  WorkspaceActionNotAllowed,
  type WorkspacesUnavailable,
} from "@zeke/shared/Server";
import { Context, Effect } from "effect";
import { channelFailures, type ChannelWriteFailure } from "./Channels.ts";
import { databaseFailures, runOn, workspacesUnavailable } from "./Workspaces.ts";

/**
 * Pinned messages, for the routes in `pinRoutes.ts` after sign-in and
 * `Channels.accessForUser`. `Server.ts` picks the implementation, and tests
 * provide their own. A failed query is logged only by its category.
 */

/** The one answer for a message a pin does not show: as an edit's or a reaction's. */
const pinMessageNotFound = new MessageNotFound({
  message: "This message is not in this channel, or it was deleted.",
});

const joinFirst = new WorkspaceActionNotAllowed({ message: pinJoinFirstRefusal });
const channelArchived = new ChannelArchived({ message: archivedChannelRefusal });
const notPinnable = new MessageNotPinnable({ message: messageNotPinnableRefusal });
const limitReached = new PinLimitReached({ message: pinLimitRefusal });

/** The refusals a pin or an unpin shares. */
const pinFailures = {
  ...channelFailures,
  WorkspaceRoleNotAllowed: () => Effect.fail(joinFirst),
  ChannelArchived: () => Effect.fail(channelArchived),
  PinMessageNotFound: () => Effect.fail(pinMessageNotFound),
  PinEntryNotPinnable: () => Effect.fail(notPinnable),
};

/** The ways a pin or an unpin can fail. */
export type PinFailure =
  ChannelWriteFailure | ChannelArchived | MessageNotFound | MessageNotPinnable | PinLimitReached;

export class Pins extends Context.Service<
  Pins,
  {
    /** A page of the channel's pins (`listPinnedMessages` in `@zeke/db`). */
    readonly list: (
      access: ChannelAccess,
      query: PinnedMessagesQuery,
    ) => Effect.Effect<PinnedMessagesPage, ChannelNotFound | WorkspacesUnavailable>;
    /** Pins the message; see `pinMessage` in `@zeke/db` for the refusals. */
    readonly pin: (
      access: ChannelAccess,
      messageId: string,
    ) => Effect.Effect<PinChange, PinFailure>;
    /** Unpins the message; see `unpinMessage` in `@zeke/db`. */
    readonly unpin: (
      access: ChannelAccess,
      messageId: string,
    ) => Effect.Effect<PinChange, PinFailure>;
  }
>()("@zeke/server/Pins") {
  /** For a server without a database: every call answers 503. */
  static readonly unavailable = Pins.of({
    list: () => Effect.fail(workspacesUnavailable),
    pin: () => Effect.fail(workspacesUnavailable),
    unpin: () => Effect.fail(workspacesUnavailable),
  });

  /** For a server with a database. */
  static readonly fromDatabase = (database: Database["Service"]) => {
    const run = runOn(database);
    return Pins.of({
      list: (access, query) =>
        run(listPinnedMessages(access, query)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            NoChannelAccess: channelFailures.NoChannelAccess,
          }),
        ),
      pin: (access, messageId) =>
        run(pinMessage(access, messageId)).pipe(
          Effect.catchTags({
            ...pinFailures,
            PinLimitExceeded: () => Effect.fail(limitReached),
          }),
        ),
      unpin: (access, messageId) =>
        run(unpinMessage(access, messageId)).pipe(Effect.catchTags(pinFailures)),
    });
  };
}
