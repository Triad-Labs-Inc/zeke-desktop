import {
  type Channel,
  type Conversation,
  type Message,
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
  anotherCompany,
  type StudioSendPlace,
  studioSendPlaceName,
  type StudioSendReason,
  type StudioWorkspaceSend,
} from "@zeke/shared/studioWorkspaceSends";
import { DateTime, Deferred, Effect, Exit, type Scope } from "effect";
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
import { type StudioNotices, type StudioSending, WorkspaceSendFailed } from "./StudioSending.ts";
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
 *   another company read it, when it notifies everyone, when the thread holds something
 *   private from elsewhere, and until they agreed that it sends (`fullAccessMaySend`): a
 *   thread may have it from before it did.
 * - It is written down before it leaves, with the id the server knows it by, so a call or a
 *   press that is tried again never sends it twice. A try without an answer is called sent or
 *   not sent only once the server was asked for that id (`findArrived`).
 * - The server is asked with nothing locked, so what a press or a delivery reads or writes after
 *   that happens under the scope's lock, once the scope is known to be open and the message still
 *   wanted. The agent's call itself never waits for that lock.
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

/** Companies as the person reads them, each once: one without a name shows beside the others. */
const companyNames = (companies: ReadonlyArray<string | null>): ReadonlyArray<string> => [
  ...new Set(companies.map((company) => plainName(company ?? "", anotherCompany))),
];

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
    companies: companyNames(strangers.map(({ company }) => company)),
  };
};

/** What a message said: its own words, or `sent` once it was deleted, which leaves it none. */
const wordsOf = ({ text, deletedAt = null }: Message, sent: string): string =>
  deletedAt === null ? text : sent;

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

/** Its thread was deleted, or it was settled or closed before. */
const isOver = (
  error: StudioStoreError,
): error is StudioInvalidTransitionError | StudioNotFoundError =>
  error instanceof StudioInvalidTransitionError || error instanceof StudioNotFoundError;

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
      // Nobody is told, or trusted, that no new company reads it when that can't be read.
      const sharing = isExternal ? yield* sending.companiesIn(scope, channel.id) : null;
      return {
        kind: "channel" as const,
        channelId: channel.id,
        personId: null,
        name: plainName(channel.name, "channel"),
        people: channel.memberCount,
        slackChannel: slack === null ? null : plainName(slack.channelName, "channel"),
        isExternal,
        companies: companyNames(sharing?.companies ?? []),
        sharedChangedAt: sharing?.changedAt ?? null,
      };
    });

  /** Everyone in the workspace. One that can't be read now is no reason to call anybody gone. */
  const membersOf = (scope: StudioScope) =>
    workspace.members(scope).pipe(
      Effect.map(({ members }) => members),
      Effect.catchTag("WorkspaceReadFailed", ({ reason }) =>
        reason === "not_found" || reason === "invalid"
          ? Effect.succeed([])
          : Effect.fail(
              reason === "signed_out"
                ? new WorkspaceSendFailed({ reason, message: "Sign in to this account again." })
                : new WorkspaceSendFailed({
                    reason: "unknown",
                    message: "Zeke could not reach the workspace. Try again.",
                  }),
            ),
      ),
    );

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
            : (yield* membersOf(scope)).find(({ userId }) => userId === personId);
        if (member === undefined) return placeNotFound;
        const known = conversations.find(
          (each) =>
            (member.userId === scope.accountId && each.isNotes) ||
            (isDm(each) && each.people.some(({ userId }) => userId === member.userId)),
        );
        // The server says whether they may write to each other, which their list does not, and
        // which direct message they have when that is newer than the list.
        const existing =
          known ??
          (yield* sending.findDm(scope, member.userId).pipe(
            Effect.catchIf(
              ({ reason }) => reason === "refused",
              () => Effect.succeed("refused" as const),
            ),
          ));
        if (existing === "refused") return placeNotFound;
        place =
          existing === null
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
            : { ...dmPlace(scope, existing), personId: member.userId };
        isInSlack = (existing?.slack ?? null) !== null && existing?.slack?.outbound !== false;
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

  /** Does `work` under the scope's lock, or nothing (`undefined`) once the scope was closed. */
  const whileOpen = <A, E>(
    scope: StudioScope,
    work: Effect.Effect<A, E>,
  ): Effect.Effect<A | undefined, E> =>
    deps.withScopeLock(
      Effect.suspend((): Effect.Effect<A | undefined, E> =>
        deps.isScopeOpen(scope) ? work : Effect.undefined,
      ),
    );

  /** Records what became of one, if its thread is still there to say it in. Holds the scope's lock. */
  const settle = (
    scope: StudioScope,
    id: string,
    outcome: WorkspaceSendOutcome,
    answer?: string,
  ): Effect.Effect<
    { readonly send: SavedWorkspaceSend; readonly answer: StudioThreadMessage | null } | undefined,
    StudioStoreError
  > =>
    whileOpen(
      scope,
      Effect.gen(function* () {
        const settled = yield* store.settleWorkspaceSend(scope, {
          id,
          outcome,
          ...(answer === undefined ? {} : { answer }),
        });
        yield* deps.changed(scope, settled.send);
        if (settled.answer !== null) yield* deps.mailbox.saved(scope, [settled.answer]);
        if (settled.send.isAsked) yield* deps.feed.changed(scope);
        return settled;
      }),
    );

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
        text: wordsOf(message, text),
        messageId: message.id,
        at: DateTime.formatIso(message.createdAt),
      };
    });

  /**
   * An earlier try the server never answered, when it did arrive; `null` when it did not. Fails
   * while nobody can say: the message must then be called neither sent nor not sent.
   */
  const findArrived = (
    scope: StudioScope,
    send: SavedWorkspaceSend,
  ): Effect.Effect<Extract<WorkspaceSendOutcome, { status: "sent" }> | null, WorkspaceSendFailed> =>
    Effect.gen(function* () {
      const { place } = send;
      const channelId =
        place.channelId ??
        (place.personId === null
          ? null
          : ((yield* sending.findDm(scope, place.personId))?.id ?? null));
      if (channelId === null) return null;
      const message = yield* sending.findSent(scope, channelId, send.clientMessageId);
      return message === null
        ? null
        : {
            status: "sent",
            place: { ...place, channelId },
            text: wordsOf(message, send.text),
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
    /** Whether an earlier try may have arrived. */
    isAgain: boolean,
  ): Effect.Effect<Delivery, StudioStoreError> =>
    Effect.gen(function* () {
      const key = keyOf(scope, send.id);
      const running = onTheirWay.get(key);
      if (running !== undefined) return yield* Deferred.await(running);
      const done = yield* Deferred.make<Delivery, StudioStoreError>();
      onTheirWay.set(key, done);
      yield* Effect.gen(function* () {
        const posted = yield* post(scope, send, send.text).pipe(
          Effect.catchIf(
            ({ reason }) => isAgain && reason !== "unknown",
            // Refused now, which says nothing of the earlier try.
            (failure) =>
              findArrived(scope, send).pipe(
                Effect.mapError(
                  ({ message }) => new WorkspaceSendFailed({ reason: "unknown", message }),
                ),
                Effect.flatMap((arrived) =>
                  arrived === null ? Effect.fail(failure) : Effect.succeed(arrived),
                ),
              ),
          ),
          Effect.map((outcome) => {
            const sent = { ...send, ...outcome, settledAt: outcome.at };
            return { outcome, delivery: { kind: "sent", send: sent } satisfies Delivery };
          }),
          Effect.catchTag("WorkspaceSendFailed", ({ reason, message }) =>
            Effect.succeed({
              // The server may have it, so it stays on its way until the same call is made again.
              outcome:
                reason === "unknown" ? null : { status: "failed" as const, failure: message },
              delivery: { kind: "not_sent", reason, message } satisfies Delivery,
            }),
          ),
          // Before the lock: whoever deletes the thread holds it until this call has its answer.
          Effect.onExit((exit) =>
            Deferred.done(
              done,
              Exit.map(exit, ({ delivery }) => delivery),
            ),
          ),
        );
        if (posted.delivery.kind === "sent") {
          // It was sent, so they are told, whatever became of its thread meanwhile.
          const title = `${send.agent} sent a message as you`;
          yield* notify(scope, posted.delivery.send, title, messageTarget(posted.delivery.send));
        }
        if (posted.outcome === null) return;
        yield* settle(scope, send.id, posted.outcome).pipe(
          Effect.catchIf(isOver, () => Effect.void),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Zeke could not record what became of an agent's message.", cause),
        ),
        Effect.ensuring(Effect.sync(() => onTheirWay.delete(key))),
        Effect.forkIn(deps.serviceScope),
      );
      return yield* Deferred.await(done);
    });

  const deliverFor = (
    call: ZekeToolCall,
    send: SavedWorkspaceSend,
    isAgain: boolean,
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    deliver(call.scope, send, isAgain).pipe(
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
        return call.canStillAct() ? yield* deliverFor(call, before, true) : tooLate;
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
      const permissionMode = run.target.options.permissionMode;
      // Never under the scope's lock, which deleting or settling the thread holds until this call
      // is over. For the same reason nothing here outlives the thread or the scope.
      const saved = yield* Effect.uninterruptible(
        // Whole, or a call that ran out of time would leave a question no window heard about.
        Effect.gen(function* () {
          if (!call.canStillAct() || !deps.isScopeOpen(scope)) return tooLate;
          const reasons = yield* reasonsToAsk(scope, chatId, place, text);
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
          if (
            permissionMode === "full_access" &&
            reasons.length === 0 &&
            (yield* store.getSettings(scope)).fullAccessMaySend === true
          ) {
            const begun = yield* store.beginWorkspaceSend(scope, input);
            if (begun.kind !== "begun" && begun.kind !== "before") return refusals[begun.kind];
            yield* deps.changed(scope, begun.send);
            return { toDeliver: begun.send, isAgain: begun.kind === "before" };
          }
          const asked = yield* store.askToSend(scope, input);
          if (asked.kind !== "asked" && asked.kind !== "asked_before") {
            return refusals[asked.kind];
          }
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
      return "toDeliver" in saved ? yield* deliverFor(call, saved.toDeliver, saved.isAgain) : saved;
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

  type Answer = StudioAnswer<{ readonly send: StudioWorkspaceSend }>;

  /** Records the person's word on one, and wakes its thread with it. */
  const record = (
    scope: StudioScope,
    id: string,
    outcome: WorkspaceSendOutcome,
    answer: string,
  ): Effect.Effect<Answer, StudioStoreError> =>
    settle(scope, id, outcome, answer).pipe(
      Effect.map((settled): Answer =>
        settled === undefined ? gone : { ok: true, data: { send: settled.send } },
      ),
      Effect.catchIf(isOver, (error) =>
        Effect.succeed(
          outcome.status === "sent"
            ? fail("invalid_state", "It was sent, but its thread is no longer waiting for it.")
            : error instanceof StudioNotFoundError
              ? gone
              : closed,
        ),
      ),
    );

  const cannotTell = fail(
    "invalid_state",
    "Zeke can’t tell yet whether your earlier try was sent. Try again in a moment.",
  );
  /** What became of a press that got no answer; `null` when there was none, or it never arrived. */
  const earlierTryOf = (scope: StudioScope, send: SavedWorkspaceSend) =>
    send.isUnsure
      ? findArrived(scope, send).pipe(Effect.catch(() => Effect.succeed("unknown" as const)))
      : Effect.succeed(null);

  const declined = "The person declined to send this message.";

  const decline = (
    scope: StudioScope,
    send: SavedWorkspaceSend,
  ): Effect.Effect<Answer, StudioStoreError> =>
    Effect.gen(function* () {
      const arrived = yield* earlierTryOf(scope, send);
      if (arrived === "unknown") return cannotTell;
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
      const refused = (before: SavedWorkspaceSend, message: string) =>
        Effect.gen(function* () {
          // Refused now, which says nothing of an earlier try.
          const arrived = yield* earlierTryOf(scope, before);
          if (arrived === "unknown") return cannotTell;
          return arrived === null
            ? yield* record(
                scope,
                send.id,
                { status: "failed", failure: message },
                `The person pressed Send, but the message was not sent to ${studioSendPlaceName(shown)}: they can’t post there now.`,
              )
            : yield* record(scope, send.id, arrived, wasSent(send, arrived));
        });
      // As of now: what was true when it was asked may not be any more.
      const found = yield* findPlace(scope, shown.channelId ?? shown.personId ?? "", {
        thread: shown.replyTo?.messageId ?? null,
        alsoInChannel: shown.alsoInChannel,
        byName: false,
      });
      if (!found.ok) {
        return found.agent.error === "storage_error"
          ? fail("invalid_state", found.person)
          : yield* refused(send, found.person);
      }
      const problem = textProblem(text, found.isInSlack, send.agent);
      if (problem !== null) return fail("invalid_request", problem.person);
      const { place } = found;
      const isNamedNow =
        (place.isExternal && !shown.isExternal) ||
        place.companies.some((company) => !shown.companies.includes(company));
      // Slack says that a company came or went, not which: a new one may have no name yet.
      const isNewToThem =
        isNamedNow ||
        (place.isExternal && (place.sharedChangedAt ?? null) !== (shown.sharedChangedAt ?? null));
      const updated = yield* whileOpen(
        scope,
        Effect.gen(function* () {
          // Stopped, gone on from, settled or deleted while the server was asked: it stays here.
          const waiting = yield* findWaiting(scope, send.id);
          if (!waiting.ok) return waiting;
          // Before it leaves, so that nobody can call it declined while it may have arrived.
          const isUnsure = isNewToThem ? waiting.data.isUnsure : true;
          const data = yield* store.updateWorkspaceSend(scope, { id: send.id, place, isUnsure });
          if (isNewToThem) yield* deps.changed(scope, data);
          return { ok: true as const, data, before: waiting.data };
        }),
      );
      if (updated === undefined) return gone;
      if (!updated.ok) return updated;
      if (isNewToThem) {
        return fail(
          "invalid_state",
          isNamedNow
            ? "People of another company can read this now. Look again, then press Send."
            : "The companies this channel is shared with changed. Look again, then press Send.",
        );
      }
      const posted = yield* post(scope, updated.data, text).pipe(Effect.result);
      if (posted["_tag"] === "Success") {
        return yield* record(scope, send.id, posted.success, wasSent(send, posted.success));
      }
      const { reason, message } = posted.failure;
      if (reason === "refused") return yield* refused(updated.before, message);
      yield* whileOpen(
        scope,
        store
          .updateWorkspaceSend(scope, {
            id: send.id,
            place,
            isUnsure: reason === "unknown" || updated.before.isUnsure,
          })
          .pipe(Effect.flatMap((kept) => deps.changed(scope, kept))),
      ).pipe(Effect.catchIf(isOver, () => Effect.void));
      return fail(reason === "signed_out" ? "not_signed_in" : "invalid_state", message);
    }).pipe(
      Effect.catchTag("WorkspaceSendFailed", ({ reason, message }) =>
        Effect.succeed(fail(reason === "signed_out" ? "not_signed_in" : "invalid_state", message)),
      ),
    );

  /**
   * What the person pressed. One press at a time, and it reads the message only once it is that
   * one, or it would not know of a try before it. It holds no lock while it is sent.
   */
  const answerAsPerson = (
    scope: StudioScope,
    { sendId, action }: Pick<StudioAnswerSendRequest, "sendId" | "action">,
  ): Effect.Effect<Answer, StudioStoreError> =>
    Effect.suspend(() => {
      const key = keyOf(scope, sendId);
      if (beingAnswered.has(key)) return Effect.succeed(beingSent);
      beingAnswered.add(key);
      return Effect.gen(function* () {
        const waiting = yield* whileOpen(scope, findWaiting(scope, sendId));
        if (waiting === undefined) return gone;
        if (!waiting.ok) return waiting;
        return action.kind === "decline"
          ? yield* decline(scope, waiting.data)
          : yield* sendForPerson(scope, waiting.data, action.text);
      }).pipe(Effect.ensuring(Effect.sync(() => beingAnswered.delete(key))));
    });
  const beingAnswered = new Set<string>();

  return { sendChannelMessage, answerAsPerson };
};

export type StudioWorkspaceSending = ReturnType<typeof makeStudioWorkspaceSending>;
