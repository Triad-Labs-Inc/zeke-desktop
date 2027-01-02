import type { ChannelList, Conversation, Message, StudioScope } from "@zeke/shared";
import { Context, type Effect, Schema } from "effect";
import type { NotificationContent } from "@zeke/shared/notificationRules";

/**
 * The one way a message leaves Studio for the workspace, an agent's or the person's own, apart from what reads it
 * (`StudioWorkspace.ts`), which cannot change anything. It only carries: who may send what,
 * where, and whether the person is asked first is `studioWorkspaceSending.ts`'s to decide.
 */

/**
 * Why it did not leave: `needs_person` is something only they can put right first, and with
 * `unknown` the server may have it. The words say nothing of a place the person cannot see.
 */
export class WorkspaceSendFailed extends Schema.TaggedError<
  WorkspaceSendFailed,
  { readonly brand: unique symbol }
>()("WorkspaceSendFailed", {
  reason: Schema.Literals(["refused", "needs_person", "signed_out", "unknown"]),
  message: Schema.String,
}) {}

type Sending<A> = Effect.Effect<A, WorkspaceSendFailed>;

export interface OutgoingMessage {
  readonly channelId: string;
  /** The same for every try: the server saves the message once and answers it again. */
  readonly clientMessageId: string;
  readonly text: string;
  readonly parentMessageId: string | null;
  readonly alsoInChannel: boolean;
  /** `null` when the person sends it themselves. */
  readonly sentByAgent: string | null;
}

export interface SharingCompanies {
  /** By name, with `null` for one that has none. Slack does not say that these are all. */
  readonly companies: ReadonlyArray<string | null>;
  /** When one last joined or left, so that a new one is noticed before it has a name. */
  readonly changedAt: string | null;
}

export class StudioSending extends Context.Service<
  StudioSending,
  {
    readonly channels: (scope: StudioScope) => Sending<ChannelList>;
    /** The direct message the person has with `userId`, `null` when there is none yet; refused when they may have none. */
    readonly findDm: (scope: StudioScope, userId: string) => Sending<Conversation | null>;
    /** The same, opened when there is none. */
    readonly openDm: (scope: StudioScope, userId: string) => Sending<Conversation>;
    /** The companies a channel is shared with through Slack; fails when they can't be read. */
    readonly companiesIn: (scope: StudioScope, channelId: string) => Sending<SharingCompanies>;
    /** The person's own message with this `clientMessageId`, `null` when it never arrived. */
    readonly findSent: (
      scope: StudioScope,
      channelId: string,
      clientMessageId: string,
    ) => Sending<Message | null>;
    readonly send: (scope: StudioScope, message: OutgoingMessage) => Sending<Message>;
  }
>()("@zeke/desktop/StudioSending") {}

/** What a notification about an agent's message opens. */
export type StudioNoticeTarget =
  | { readonly kind: "thread"; readonly chatId: string }
  | {
      readonly kind: "message";
      readonly channelId: string;
      readonly messageId: string;
      readonly threadParentId: string | null;
    };

/** Tells the person, wherever they are in the app or out of it, what an agent sent or wants to. */
export class StudioNotices extends Context.Service<
  StudioNotices,
  {
    /** `text` is left out when the person's settings say so. Never fails. */
    readonly show: (
      scope: StudioScope,
      notice: Pick<NotificationContent, "title" | "subtitle"> & {
        readonly id: string;
        readonly text: string;
        readonly target: StudioNoticeTarget;
      },
    ) => Effect.Effect<void>;
  }
>()("@zeke/desktop/StudioNotices") {}
