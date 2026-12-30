import {
  type Channel,
  type Conversation,
  type StudioScope,
  type StudioThreadMessage,
  zekeMaxChannelMessagesPerRun,
  type zekeSendChannelMessageTool,
  type ZekeToolResponse,
  zekeToolTimeoutMillis,
} from "@zeke/shared";
import { conversationTitleOf } from "@zeke/shared/conversationTitles";
import { mentionClaimsOf, plainMessageText } from "@zeke/shared/mentionClaims";
import { maxMentionedPeople } from "@zeke/shared/mentionTokens";
import { messageMaxLength, messageTextProblem } from "@zeke/shared/messageText";
import { plainName } from "@zeke/shared/notificationRules";
import { slackTextMaxLength } from "@zeke/shared/slackChannelLimits";
import { slackLengthOf } from "@zeke/shared/slackText";
import { readStudioReference, studioLinkSource } from "@zeke/shared/studioLinks";
import {
  type StudioSendPlace,
  studioSendPlaceName,
  type StudioSendReason,
  type StudioWorkspaceSend,
} from "@zeke/shared/studioWorkspaceSends";
import { DateTime, Deferred, Effect, type Scope } from "effect";
import type { StudioAnswer, StudioAnswerSendRequest } from "../../studioIpc.ts";
import { studioQuestionLimits } from "./store/studioQuestionOps.ts";
import {
  StudioInvalidTransitionError,
  StudioNotFoundError,
  type StudioStoreError,
  type StudioStoreService,
} from "./store/StudioStore.ts";
import type { SavedWorkspaceSend, WorkspaceSendOutcome } from "./store/studioWorkspaceSendOps.ts";
import { uuidOfCall } from "./studioCallKey.ts";
import { studioAgentNames } from "./studioContextHandoff.ts";
import { canBeGivenDms, type DmGrantLookup } from "./studioDmGrants.ts";
import type { StudioMailboxService } from "./studioMailbox.ts";
import type { StudioQuestionFeed } from "./studioQuestionFeed.ts";
import type { StudioNotices, StudioSending, WorkspaceSendFailed } from "./StudioSending.ts";
import type { StudioWorkspaceService } from "./StudioWorkspace.ts";
import { conversationsIn } from "./studioWorkspaceReading.ts";
import type { ZekeToolCall } from "./studioZekeTools.ts";

/**
 * How an agent sends a message to a channel or direct message as the person.
 *
 * Studio lets the tool through in every permission mode, so all rules are here:
 *
 * - Only in a thread the person works in themselves, on their own word: never in a sub-thread,
 *   one that only reads, or a turn another thread started, whatever the mode.
 * - Only where the person is, as the server says at that moment, both when it is asked for and
 *   when it leaves. A place they cannot reach is as unknown as one that never was.
 * - Only to a server that keeps the agent's name with the message.
 * - Without Full access the person sends it. With Full access they still do when people of
 *   another company read it, when it notifies everyone, and when the thread holds something
 *   private from elsewhere.
 * - It is written down before it leaves, with the id the server knows it by, so a call or a
 *   press that is tried again never sends it twice.
 */

type SendArgs = typeof zekeSendChannelMessageTool.args.Type;
type Failure = Extract<ZekeToolResponse, { readonly ok: false }>;

const refuse = (error: Failure["error"], message: string): Failure => ({
  ok: false,
  error,
  message,
});

/** Why something can't be sent, for its agent, and as the person reads it. */
interface Refusal {
  readonly ok: false;
  readonly agent: Failure;
  readonly person: string;
}
const no = (error: Failure["error"], agent: string, person: string): Refusal => ({
  ok: false,
  agent: refuse(error, `Nothing was sent. ${agent}`),
  person,
});

const cannotPost = "You can’t post there.";
const placeNotFound = no(
  "not_found",
  "The person is in no channel or direct message with that ID or name, and there is nobody with that ID they can write to. zeke_list_channels lists their channels.",
  cannotPost,
);
const serverTooOld = no(
  "not_allowed",
  "This workspace’s server can’t show which agent sent a message yet, so agents can’t send any. Tell the person, and give them the text instead.",
  "This workspace’s server can’t take messages from agents yet.",
);
const parentNotFound = no(
  "not_found",
  "There is no message with that ID there to reply to.",
  "The message it replies to is gone.",
);
const notTheirs =
  "Nothing was sent. Only a thread the person works in themselves can send messages as them, in a turn they started: not one another agent started, one that only reads, or a turn another thread’s message started. No permission mode changes this. Put the text in your answer instead.";
const waitingNext =
  "Saved for the person's approval. End your turn now without asking again in your reply; once they send or decline it, your next turn starts by itself.";
const tooLate = refuse("storage_error", "Zeke was too busy to do this in time. Nothing was sent.");
const unknownOutcome = refuse(
  "outcome_unknown",
  "Zeke got no answer from the workspace, so the message may have arrived. Send the very same call again: it is never sent twice.",
);

const refusals = {
  run_ended: refuse("not_found", "This turn is over, so nothing was sent."),
  too_many_sends: refuse(
    "limit_exceeded",
    `Nothing was sent: this turn already sent, or asked to send, ${zekeMaxChannelMessagesPerRun} messages. End your turn.`,
  ),
  too_many_open: refuse(
    "limit_exceeded",
    `Nothing was sent: ${studioQuestionLimits.open} questions of yours still wait for the person. End your turn.`,
  ),
  too_many_in_run: refuse(
    "limit_exceeded",
    "Nothing was sent: this turn already asked the person too much. End your turn.",
  ),
} as const;

/** What `text` can't be sent for, wherever it goes. */
const textProblem = (text: string, isInSlack: boolean, agent: string): Refusal | null => {
  const problem = messageTextProblem(text);
  if (problem === "empty") {
    return no("invalid_payload", "`text` has no words in it.", "Write a message first.");
  }
  if (problem === "not-storable") {
    return no(
      "invalid_payload",
      "`text` holds characters that can’t be saved.",
      "It holds characters that can’t be saved.",
    );
  }
  if (problem === "too-long") {
    return no(
      "limit_exceeded",
      `A message has at most ${messageMaxLength} characters. Shorten it.`,
      `A message can have at most ${messageMaxLength.toLocaleString("en-US")} characters.`,
    );
  }
  if (isInSlack && slackLengthOf(text, agent) > slackTextMaxLength) {
    return no(
      "limit_exceeded",
      `It also goes to Slack, where it has at most ${slackTextMaxLength} characters. Shorten it.`,
      `It also goes to Slack, where it can have at most ${slackTextMaxLength.toLocaleString("en-US")} characters.`,
    );
  }
  if (mentionClaimsOf(text).userIds.length > maxMentionedPeople) {
    return no(
      "limit_exceeded",
      `A message mentions at most ${maxMentionedPeople} people.`,
      `A message can mention at most ${maxMentionedPeople} people.`,
    );
  }
  return null;
};

const studioLink = new RegExp(studioLinkSource, "iu");

type Found = { readonly ok: true; readonly place: StudioSendPlace; readonly isInSlack: boolean };

/** Everything the caller wants of a place, apart from which one. */
interface PlaceOptions {
  readonly thread: string | null;
  readonly alsoInChannel: boolean;
  /** Whether a channel's name names it too. */
  readonly byName: boolean;
}

export interface StudioWorkspaceSendingDeps extends DmGrantLookup {
  readonly store: StudioStoreService;
  readonly workspace: StudioWorkspaceService;
  readonly sending: StudioSending["Service"];
  readonly notices: StudioNotices["Service"];
  readonly mailbox: Pick<StudioMailboxService, "saved">;
  readonly feed: Pick<StudioQuestionFeed, "changed">;
  /** Tells the window what became of one. */
  readonly changed: (scope: StudioScope, send: StudioWorkspaceSend) => Effect.Effect<void>;
  /** What leaves is written down there, also when its agent has stopped waiting. */
  readonly serviceScope: Scope.Scope;
  readonly withScopeLock: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  readonly isScopeOpen: (scope: StudioScope) => boolean;
  readonly isChatDeleting: (scope: StudioScope, chatId: string) => boolean;
}

/** Of the time an agent waits, what is left for handing it the answer. */
const answerMarginMillis = 1_000;

type Delivery =
  | { readonly kind: "sent"; readonly send: SavedWorkspaceSend }
  | {
      readonly kind: "not_sent";
      readonly reason: WorkspaceSendFailed["reason"];
      readonly message: string;
    };

const isDm = ({ people, slackPeople = [], isNotes }: Conversation): boolean =>
  !isNotes && people.length === 2 && slackPeople.length === 0;

const dmPlace = (scope: StudioScope, conversation: Conversation) => {
  const { people, slackPeople = [], slack = null } = conversation;
  const strangers = slackPeople.filter(({ external }) => external);
  return {
    kind: "dm" as const,
    channelId: conversation.id,
    personId: null,
    name: plainName(conversationTitleOf(conversation, scope.accountId), "someone"),
    people: people.length + slackPeople.length > 2 ? people.length + slackPeople.length : null,
    slackChannel: null,
    isExternal: slack?.external === true || strangers.length > 0,
    companies: [
      ...new Set(
        strangers.flatMap(({ company }) => {
          const name = plainName(company ?? "", "");
          return name === "" ? [] : [name];
        }),
      ),
    ],
  };
};

/** Everyone else in it left the workspace, so the server takes nothing for it. */
const isDeserted = ({ people, slackPeople = [], isNotes }: Conversation, viewerId: string) =>
  !isNotes &&
  slackPeople.length === 0 &&
  people.every(({ userId, isInWorkspace }) => userId === viewerId || !isInWorkspace);

const messageTarget = ({ place, messageId }: SavedWorkspaceSend) => ({
  kind: "message" as const,
  channelId: place.channelId ?? "",
  messageId: messageId ?? "",
  threadParentId: place.alsoInChannel ? null : (place.replyTo?.messageId ?? null),
});

const keyOf = ({ accountId, workspaceId }: StudioScope, id: string) =>
  `${accountId}:${workspaceId}:${id}`;

const answerOf = ({ status, isOpen, place, messageId, failure }: SavedWorkspaceSend) => {
  const to = { to: { kind: place.kind, name: studioSendPlaceName(place) } };
  if (status === "sent") {
    return { ok: true, data: { state: "sent", ...to, messageId } } satisfies ZekeToolResponse;
  }
  if (status === "waiting" && isOpen) {
    return {
      ok: true,
      data: { state: "waiting", ...to, next: waitingNext },
    } satisfies ZekeToolResponse;
  }
  return status === "failed"
    ? refuse("not_allowed", `Nothing was sent: ${failure ?? cannotPost}`)
    : refuse("not_allowed", "The person did not send this message. Do not ask again.");
};

const fail = (
  error: "not_found" | "invalid_state" | "invalid_request" | "not_signed_in",
  message: string,
): StudioAnswer<never> => ({ ok: false, error, message });

const wasSent = (
  send: SavedWorkspaceSend,
  { text, place }: { readonly text: string; readonly place: StudioSendPlace },
): string => {
  const name = studioSendPlaceName(place);
  return text === send.text
    ? `The person sent your message to ${name} as you wrote it.`
    : `The person changed your message, then sent it to ${name}. This is what was sent:\n${text
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n")}`;
};

export const makeStudioWorkspaceSending = (deps: StudioWorkspaceSendingDeps) => {
  const { store, workspace, sending } = deps;

  const channelPlace = (scope: StudioScope, channel: Channel) =>
    Effect.gen(function* () {
      const slack = channel.slack ?? null;
      const isExternal = slack?.shared === true;
      return {
        kind: "channel" as const,
        channelId: channel.id,
        personId: null,
        name: plainName(channel.name, "channel"),
        people: channel.memberCount,
        slackChannel: slack === null ? null : plainName(slack.channelName, "channel"),
        isExternal,
        companies: isExternal ? yield* sending.companiesIn(scope, channel.id) : [],
      };
    });

  /** The place `reference` names, if the person can post there at this moment. */
  const findPlace = (
    scope: StudioScope,
    reference: string,
    { thread, alsoInChannel, byName }: PlaceOptions,
  ): Effect.Effect<Found | Refusal, WorkspaceSendFailed> =>
    Effect.gen(function* () {
      const list = yield* sending.channels(scope);
      if (list.agentSendSupported !== true) return serverTooOld;
      const id = (readStudioReference("channel", reference) ?? readStudioReference("dm", reference))
        ?.trim()
        .toLowerCase();
      const joined = list.channels.filter(({ isInChannel }) => isInChannel);
      const channel =
        joined.find((each) => each.id === id) ??
        (byName && id !== undefined
          ? joined.find((each) => each.name.toLowerCase() === id.replace(/^#\s*/u, ""))
          : undefined);
      const conversations = conversationsIn(list);
      const conversation = conversations.find((each) => each.id === id);
      let isInSlack = false;
      let place: Omit<StudioSendPlace, "replyTo" | "alsoInChannel">;
      if (channel !== undefined) {
        if ((channel.archivedAt ?? null) !== null) {
          return no("not_allowed", "That channel is archived.", "That channel is archived.");
        }
        isInSlack = (channel.slack ?? null) !== null && channel.slack?.synced !== false;
        place = yield* channelPlace(scope, channel);
      } else if (conversation !== undefined) {
        if (isDeserted(conversation, scope.accountId)) {
          return no("not_allowed", "That person has left the workspace.", cannotPost);
        }
        isInSlack = (conversation.slack ?? null) !== null && conversation.slack?.outbound !== false;
        place = dmPlace(scope, conversation);
      } else {
        const personId = readStudioReference("person", reference)?.trim();
        const member =
          personId === undefined
            ? undefined
            : (yield* workspace.members(scope).pipe(
                Effect.map(({ members }) => members),
                Effect.orElseSucceed(() => []),
              )).find(({ userId }) => userId === personId);
        if (member === undefined) return placeNotFound;
        const known = conversations.find(
          (each) =>
            (member.userId === scope.accountId && each.isNotes) ||
            (isDm(each) && each.people.some(({ userId }) => userId === member.userId)),
        );
        // The server says whether they may write to each other, which their list does not.
        const mayWrite =
          known !== undefined ||
          (yield* sending.findDm(scope, member.userId).pipe(
            Effect.as(true),
            Effect.catchIf(
              ({ reason }) => reason === "refused",
              () => Effect.succeed(false),
            ),
          ));
        if (!mayWrite) return placeNotFound;
        place =
          known === undefined
            ? {
                kind: "dm",
                channelId: null,
                personId: member.userId,
                name: plainName(member.name, "someone"),
                people: null,
                slackChannel: null,
                isExternal: false,
                companies: [],
              }
            : { ...dmPlace(scope, known), personId: member.userId };
        isInSlack = (known?.slack ?? null) !== null && known?.slack?.outbound !== false;
      }
      if (thread === null) {
        return {
          ok: true,
          isInSlack,
          place: { ...place, replyTo: null, alsoInChannel: false },
        };
      }
      if (place.channelId === null) return parentNotFound;
      const { channelId } = place;
      const page = yield* workspace.replies(scope, channelId, thread, { limit: 1 }).pipe(
        Effect.catchTag("WorkspaceReadFailed", ({ reason }) =>
          reason === "not_found" || reason === "invalid"
            ? Effect.succeed(null)
            : // Nothing is sent before this is known.
              Effect.succeed("unreachable" as const),
        ),
      );
      if (page === "unreachable") {
        return no(
          "storage_error",
          "Zeke could not reach the workspace. Try again.",
          "Zeke could not reach the workspace. Try again.",
        );
      }
      const parent = page?.parent;
      if (parent === undefined || parent.channelId !== channelId) return parentNotFound;
      if ((parent.deletedAt ?? null) !== null || parent.event !== null) return parentNotFound;
      if (parent.reply !== null) {
        return no(
          "invalid_payload",
          `That message is itself a reply. Give the message its thread started with: ${parent.reply.parentMessageId}.`,
          "That message can’t have replies.",
        );
      }
      return {
        ok: true,
        isInSlack,
        place: {
          ...place,
          replyTo: {
            messageId: parent.id,
            author: plainName(parent.author?.name ?? parent.slackAuthor?.name ?? "", "a message"),
          },
          alsoInChannel,
        },
      };
    });

  /** Why the person is asked although their agent has Full access. */
  const reasonsToAsk = (scope: StudioScope, chatId: string, place: StudioSendPlace, text: string) =>
    store.listPrivateReads(scope, chatId).pipe(
      Effect.map((reads): ReadonlyArray<StudioSendReason> => {
        const claims = mentionClaimsOf(text);
        const elsewhere = reads.find(({ placeId }) => placeId !== place.channelId);
        return [
          ...(place.isExternal ? [{ kind: "external" as const }] : []),
          ...(claims.channel || claims.here ? [{ kind: "everyone" as const }] : []),
          ...(elsewhere === undefined
            ? []
            : [
                {
                  kind: "private_read" as const,
                  place: elsewhere.kind,
                  label: elsewhere.label,
                  isThroughThread: elsewhere.isThroughThread,
                },
              ]),
        ];
      }),
    );

  const notify = (
    scope: StudioScope,
    send: SavedWorkspaceSend,
    title: string,
    target: Parameters<StudioNotices["Service"]["show"]>[1]["target"],
  ) =>
    Effect.gen(function* () {
      const names =
        mentionClaimsOf(send.text).userIds.length === 0
          ? new Map<string, string>()
          : yield* workspace.members(scope).pipe(
              Effect.map(({ members }) => new Map(members.map((each) => [each.userId, each.name]))),
              Effect.orElseSucceed(() => new Map<string, string>()),
            );
      yield* deps.notices.show(scope, {
        id: `agent-message:${send.id}`,
        title,
        subtitle: studioSendPlaceName(send.place),
        text: plainMessageText(send.text, (userId) => names.get(userId)).trim(),
        target,
      });
    }).pipe(Effect.forkIn(deps.serviceScope), Effect.asVoid);

  /** Records what became of one, if its thread is still there to say it in. */
  const settle = (
    scope: StudioScope,
    id: string,
    outcome: WorkspaceSendOutcome,
    answer?: string,
  ): Effect.Effect<
    { readonly send: SavedWorkspaceSend; readonly answer: StudioThreadMessage | null } | undefined,
    StudioStoreError
  > =>
    Effect.gen(function* () {
      if (!deps.isScopeOpen(scope)) return undefined;
      const settled = yield* store.settleWorkspaceSend(scope, {
        id,
        outcome,
        ...(answer === undefined ? {} : { answer }),
      });
      yield* deps.changed(scope, settled.send);
      if (settled.answer !== null) yield* deps.mailbox.saved(scope, [settled.answer]);
      if (settled.send.isAsked) yield* deps.feed.changed(scope);
      return settled;
    });

  /** Hands the message to the server; the same id each time, so it is never there twice. */
  const post = (
    scope: StudioScope,
    send: SavedWorkspaceSend,
    text: string,
  ): Effect.Effect<Extract<WorkspaceSendOutcome, { status: "sent" }>, WorkspaceSendFailed> =>
    Effect.gen(function* () {
      const { place, agent, clientMessageId } = send;
      const channelId =
        place.channelId ??
        (place.personId === null ? "" : (yield* sending.openDm(scope, place.personId)).id);
      const message = yield* sending.send(scope, {
        channelId,
        clientMessageId,
        text,
        parentMessageId: place.replyTo?.messageId ?? null,
        alsoInChannel: place.alsoInChannel,
        sentByAgent: agent,
      });
      if (message.sentByAgent !== agent) {
        yield* Effect.logError("The server saved an agent's message without the agent's name.");
      }
      return {
        status: "sent",
        place: { ...place, channelId },
        // An earlier try that arrived was saved with the words it had then.
        text: message.text,
        messageId: message.id,
        at: DateTime.formatIso(message.createdAt),
      };
    });

  /** What is on its way now, by thread's account and id: a second try waits for the first. */
  const onTheirWay = new Map<string, Deferred.Deferred<Delivery, StudioStoreError>>();

  /** Sends one that needs nobody's word, and goes on when its agent has stopped waiting. */
  const deliver = (
    scope: StudioScope,
    send: SavedWorkspaceSend,
  ): Effect.Effect<Delivery, StudioStoreError> =>
    Effect.gen(function* () {
      const key = keyOf(scope, send.id);
      const running = onTheirWay.get(key);
      if (running !== undefined) return yield* Deferred.await(running);
      const done = yield* Deferred.make<Delivery, StudioStoreError>();
      onTheirWay.set(key, done);
      yield* post(scope, send, send.text).pipe(
        Effect.flatMap((outcome) =>
          settle(scope, send.id, outcome).pipe(
            Effect.map(
              (settled) => settled?.send ?? { ...send, ...outcome, settledAt: outcome.at },
            ),
            Effect.tap((sent) =>
              notify(scope, sent, `${send.agent} sent a message as you`, messageTarget(sent)),
            ),
            Effect.map((sent): Delivery => ({ kind: "sent", send: sent })),
          ),
        ),
        Effect.catchTag("WorkspaceSendFailed", ({ reason, message }) =>
          Effect.gen(function* () {
            // The server may have it, so it stays on its way until the same call is made again.
            if (reason !== "unknown") {
              yield* settle(scope, send.id, { status: "failed", failure: message });
            }
            return { kind: "not_sent", reason, message } satisfies Delivery;
          }),
        ),
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            onTheirWay.delete(key);
            return Deferred.done(done, exit);
          }),
        ),
        Effect.exit,
        Effect.forkIn(deps.serviceScope),
      );
      return yield* Deferred.await(done);
    });

  const deliverFor = (
    call: ZekeToolCall,
    send: SavedWorkspaceSend,
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    deliver(call.scope, send).pipe(
      Effect.map((delivery): ZekeToolResponse => {
        if (delivery.kind === "sent") return answerOf(delivery.send);
        return delivery.reason === "unknown"
          ? unknownOutcome
          : refuse("not_allowed", `Nothing was sent: ${delivery.message}`);
      }),
      Effect.timeoutOrElse({
        duration: Math.min(
          zekeToolTimeoutMillis,
          Math.max(0, call.deadlineAt - Date.now() - answerMarginMillis),
        ),
        orElse: () => Effect.succeed(unknownOutcome),
      }),
    );

  const sendChannelMessage = (
    call: ZekeToolCall,
    { channel, text, thread, alsoInChannel = false }: SendArgs,
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    Effect.gen(function* () {
      const { scope, chatId, runId, callKey } = call;
      const run = yield* store.getRun(scope, runId);
      // What opens a direct message to a run is what makes it the person's own turn.
      if (run === undefined || !(yield* canBeGivenDms(deps, scope, { chatId, runId }))) {
        return refuse("not_allowed", notTheirs);
      }
      const before = yield* store.getWorkspaceSend(scope, callKey);
      if (before !== undefined && (before.isAsked || before.status !== "failed")) {
        if (before.status !== "sending") return answerOf(before);
        return call.canStillAct() ? yield* deliverFor(call, before) : tooLate;
      }
      if (alsoInChannel && thread === undefined) {
        return refuse("invalid_payload", "`alsoInChannel` is only for a reply: give `thread` too.");
      }
      if (studioLink.test(text)) {
        return refuse(
          "invalid_payload",
          "Nothing was sent. A `zeke-desktop:` link opens only on this person’s computer. For a document in a Space, link its `url` (zeke_list_space_items gives it); name anything else in words.",
        );
      }
      const agent = studioAgentNames[run.target.provider];
      const found = yield* findPlace(scope, channel, {
        thread: thread ?? null,
        alsoInChannel,
        byName: true,
      });
      if (!found.ok) return found.agent;
      const problem = textProblem(text, found.isInSlack, agent);
      if (problem !== null) return problem.agent;
      const { place } = found;
      const reasons = yield* reasonsToAsk(scope, chatId, place, text);
      if (!call.canStillAct()) return tooLate;
      const input = {
        id: callKey,
        chatId,
        runId,
        clientMessageId: uuidOfCall(callKey),
        place,
        text,
        agent,
        reasons,
      };
      if (run.target.options.permissionMode === "full_access" && reasons.length === 0) {
        const begun = yield* store.beginWorkspaceSend(scope, input);
        if (begun.kind !== "begun" && begun.kind !== "before") return refusals[begun.kind];
        yield* deps.changed(scope, begun.send);
        return yield* deliverFor(call, begun.send);
      }
      // Whole, or a call that ran out of time would leave a question no window heard about.
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const asked = yield* store.askToSend(scope, input);
          if (asked.kind !== "asked" && asked.kind !== "asked_before") return refusals[asked.kind];
          if (asked.question !== null) {
            // First, so that the question is never on screen without what it is about.
            yield* deps.changed(scope, asked.send);
            yield* deps.mailbox.saved(scope, [asked.question]);
            yield* deps.feed.changed(scope);
            yield* notify(scope, asked.send, `${agent} wants to send a message`, {
              kind: "thread",
              chatId,
            });
          }
          return answerOf(asked.send);
        }),
      );
    }).pipe(
      // Only while looking where it goes: what is sent has its own answer.
      Effect.catchTag("WorkspaceSendFailed", ({ reason, message }) =>
        Effect.succeed(
          refuse(
            reason === "refused" ? "not_allowed" : "storage_error",
            reason === "unknown"
              ? "Nothing was sent: Zeke could not reach the workspace. Try again."
              : `Nothing was sent. The person has to put this right first: ${message}`,
          ),
        ),
      ),
      Effect.timeoutOrElse({
        duration: Math.max(0, call.deadlineAt - Date.now()),
        orElse: () => Effect.succeed(unknownOutcome),
      }),
    );

  const gone = fail("not_found", "This message is no longer in Studio.");
  const closed = fail("invalid_state", "This was closed before. Nothing was sent.");
  const answeredBefore = fail("invalid_state", "You already decided this one.");
  const beingSent = fail("invalid_state", "This is being sent already.");

  /** One that the person can still send or decline, or why not. */
  const findWaiting = (scope: StudioScope, sendId: string) =>
    Effect.gen(function* () {
      const send = yield* store.getWorkspaceSend(scope, sendId);
      const chat = send === undefined ? undefined : yield* store.getChat(scope, send.chatId);
      if (
        send === undefined ||
        !send.isAsked ||
        chat === undefined ||
        chat.deletedAt !== null ||
        deps.isChatDeleting(scope, chat.chatId)
      ) {
        return gone;
      }
      if (send.status !== "waiting") return answeredBefore;
      if (!send.isOpen) return closed;
      if (chat.status !== "active") {
        return fail("invalid_state", "This thread is settled. Reopen it to answer.");
      }
      return { ok: true as const, data: send };
    });

  /** The message of an earlier press the server never answered, when it did arrive. */
  const findArrived = (scope: StudioScope, send: SavedWorkspaceSend) =>
    Effect.gen(function* () {
      const { place } = send;
      const channelId =
        place.channelId ??
        (place.personId === null
          ? null
          : ((yield* sending.findDm(scope, place.personId))?.id ?? null));
      if (channelId === null) return null;
      const messages =
        place.replyTo === null
          ? (yield* workspace.messages(scope, channelId, {})).messages
          : (yield* workspace.replies(scope, channelId, place.replyTo.messageId, {})).replies;
      const message = messages.find((each) => each.clientMessageId === send.clientMessageId);
      return message === undefined
        ? null
        : {
            status: "sent" as const,
            place: { ...place, channelId },
            text: message.text,
            messageId: message.id,
            at: DateTime.formatIso(message.createdAt),
          };
    });

  type Answer = StudioAnswer<{ readonly send: StudioWorkspaceSend }>;

  /** Records the person's word on one, and wakes its thread with it. */
  const record = (
    scope: StudioScope,
    id: string,
    outcome: WorkspaceSendOutcome,
    answer: string,
  ): Effect.Effect<Answer, StudioStoreError> =>
    deps.withScopeLock(settle(scope, id, outcome, answer)).pipe(
      Effect.map((settled): Answer =>
        settled === undefined ? gone : { ok: true, data: { send: settled.send } },
      ),
      Effect.catchIf(
        (error): error is StudioInvalidTransitionError | StudioNotFoundError =>
          error instanceof StudioInvalidTransitionError || error instanceof StudioNotFoundError,
        (error) =>
          Effect.succeed(
            outcome.status === "sent"
              ? fail("invalid_state", "It was sent, but its thread is no longer waiting for it.")
              : error instanceof StudioNotFoundError
                ? gone
                : closed,
          ),
      ),
    );

  const declined = "The person declined to send this message.";

  const decline = (
    scope: StudioScope,
    send: SavedWorkspaceSend,
  ): Effect.Effect<Answer, StudioStoreError> =>
    Effect.gen(function* () {
      const arrived = send.isUnsure
        ? yield* findArrived(scope, send).pipe(
            Effect.catch(() => Effect.succeed("unknown" as const)),
          )
        : null;
      if (arrived === "unknown") {
        return fail(
          "invalid_state",
          "Zeke could not check whether it was sent before. Try again in a moment.",
        );
      }
      return arrived === null
        ? yield* record(scope, send.id, { status: "declined" }, declined)
        : yield* record(scope, send.id, arrived, wasSent(send, arrived));
    });

  const sendForPerson = (
    scope: StudioScope,
    send: SavedWorkspaceSend,
    text: string,
  ): Effect.Effect<Answer, StudioStoreError> =>
    Effect.gen(function* () {
      const { place: shown } = send;
      const refused = (message: string) =>
        record(
          scope,
          send.id,
          { status: "failed", failure: message },
          `The person pressed Send, but the message was not sent to ${studioSendPlaceName(shown)}: they can’t post there now.`,
        );
      // As of now: what was true when it was asked may not be any more.
      const found = yield* findPlace(scope, shown.channelId ?? shown.personId ?? "", {
        thread: shown.replyTo?.messageId ?? null,
        alsoInChannel: shown.alsoInChannel,
        byName: false,
      });
      if (!found.ok) {
        return found.agent.error === "storage_error"
          ? fail("invalid_state", found.person)
          : yield* refused(found.person);
      }
      const problem = textProblem(text, found.isInSlack, send.agent);
      if (problem !== null) return fail("invalid_request", problem.person);
      const { place } = found;
      const isNewToThem =
        (place.isExternal && !shown.isExternal) ||
        place.companies.some((company) => !shown.companies.includes(company));
      if (isNewToThem) {
        const updated = yield* store.updateWorkspaceSend(scope, {
          id: send.id,
          place,
          isUnsure: send.isUnsure,
        });
        yield* deps.changed(scope, updated);
        return fail(
          "invalid_state",
          "People of another company can read this now. Look again, then press Send.",
        );
      }
      // Before it leaves, so that nobody can call it declined while it may have arrived.
      const leaving = yield* store.updateWorkspaceSend(scope, {
        id: send.id,
        place,
        isUnsure: true,
      });
      const posted = yield* post(scope, leaving, text).pipe(Effect.result);
      if (posted["_tag"] === "Success") {
        return yield* record(scope, send.id, posted.success, wasSent(send, posted.success));
      }
      const { reason, message } = posted.failure;
      if (reason === "refused") return yield* refused(message);
      const updated = yield* store.updateWorkspaceSend(scope, {
        id: send.id,
        place,
        isUnsure: reason === "unknown" || send.isUnsure,
      });
      yield* deps.changed(scope, updated);
      return fail(reason === "signed_out" ? "not_signed_in" : "invalid_state", message);
    }).pipe(
      Effect.catchTag("WorkspaceSendFailed", ({ reason, message }) =>
        Effect.succeed(fail(reason === "signed_out" ? "not_signed_in" : "invalid_state", message)),
      ),
    );

  /** What the person pressed, on one {@link findWaiting} found. It holds no lock while it is sent. */
  const answerAsPerson = (
    scope: StudioScope,
    send: SavedWorkspaceSend,
    { action }: Pick<StudioAnswerSendRequest, "action">,
  ): Effect.Effect<Answer, StudioStoreError> =>
    Effect.suspend(() => {
      const key = keyOf(scope, send.id);
      if (beingAnswered.has(key)) return Effect.succeed(beingSent);
      beingAnswered.add(key);
      return (
        action.kind === "decline" ? decline(scope, send) : sendForPerson(scope, send, action.text)
      ).pipe(Effect.ensuring(Effect.sync(() => beingAnswered.delete(key))));
    });
  const beingAnswered = new Set<string>();

  return { sendChannelMessage, findWaiting, answerAsPerson };
};

export type StudioWorkspaceSending = ReturnType<typeof makeStudioWorkspaceSending>;
