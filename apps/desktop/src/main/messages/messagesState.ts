import { type LinkPreviewChanges, noLinkPreviewChanges } from "./messageLinkPreviews.ts";
import type {
  Message,
  MessageFileView,
  MessagesStatus,
  MessageViewEncoded,
  OlderMessagesStatus,
  RevealMessageView,
} from "@zeke/shared";
import { slackFileLinkOf } from "@zeke/shared/slackFiles";
import { slackReplierPersonId } from "@zeke/shared/threadSummaries";
import { DateTime } from "effect";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import type { ChannelOnScreen } from "../channels/channelLists.ts";
import type { PositionSpan, Sequence } from "../cache/messageRuns.ts";
import type { LatestKnown } from "./latestKnown.ts";
import { type MessageDeletes, noDeletes } from "./messageDeletes.ts";
import { type MessageEdits, noEdits } from "./messageEdits.ts";
import {
  noReactionFailures,
  noReactionWishes,
  type ReactionFailures,
  type ReactionWishes,
} from "./messageReactions.ts";
import type { OpenThread } from "./openThread.ts";
import type { ThreadMark } from "./threadSeen.ts";
import type { UnheldSummaries } from "./unheldSummaries.ts";

/**
 * The shape of the messages' state, which `Messages` keeps in one `Ref`,
 * and the small rules every part of it uses: whether a channel is the one
 * on screen, the tokens refused, and the sends out. The rules of the main
 * list are in `messageLists.ts`, those of the open thread in
 * `threadLists.ts` and `openThread.ts`, those of the largest positions in
 * `latestKnown.ts`. Plain values and pure functions.
 */

/** The messages of the channel on screen. */
export interface ChannelMessages {
  /** The channel the messages are for, and the token they are loaded with. */
  readonly target: ChannelOnScreen;
  readonly status: MessagesStatus;
  /**
   * The loaded main-list messages of `run`, in order of position (by
   * time), each already as the window gets it (see `messageViews.ts`).
   */
  readonly messages: ReadonlyArray<MessageViewEncoded>;
  /**
   * The span of the run the messages are of (see `messageLists.ts`);
   * `undefined` until one is loaded.
   */
  readonly run: PositionSpan | undefined;
  /**
   * The channel's latest sequence when `run.last` was its largest
   * position, read together (a page's), or the person's send that took
   * the next one; `undefined` once the run's end moved any other way
   * (`lastSequenceAfter` in `messageRuns.ts`). A send's answer with the
   * next sequence joins the run at once (`sentStretchAfter`).
   */
  readonly lastSequence: Sequence | undefined;
  /** Whether older messages exist before the first one loaded. */
  readonly hasOlder: boolean;
  readonly olderStatus: OlderMessagesStatus;
  /** The number of the newest page's load still out, if any. */
  readonly load: number | undefined;
  /** The number of the older page's load still out, if any. */
  readonly olderLoad: number | undefined;
  /** The number of the catch-up load still out, if any. */
  readonly catchUp: number | undefined;
  /**
   * How far the channel's changes to existing messages are known for the
   * run's messages ("changes known through", see `messageRuns.ts`);
   * `undefined` until a run is loaded.
   */
  readonly changesKnown: number | undefined;
  /** The number of the catch-up of changes still out, if any (`changeCatchUp.ts`). */
  readonly changeLoad: number | undefined;
  /**
   * How many late inserts the catch-up of changes added to the run since
   * it started (`lateMessagePlace` in `messageRuns.ts`); past
   * `maxLateMessagesAdded`, the newest page replaces the run instead.
   */
  readonly lateAdded: number;
  /**
   * The messages of this channel found deleted and dropped while it is on
   * screen (`isDroppedMessage`), by sequence: their id. A deleted message
   * never comes back, so a page read before the delete brings none of them
   * back, nor a thread summary whose last reply is one of them
   * (`summariesIn`). Only for this stay of the channel on screen: a load
   * of an earlier stay is dropped by its number, and the cache keeps its
   * own tombstones.
   */
  readonly dropped: ReadonlyMap<number, string>;
  /**
   * The summaries replies told of parents the main list does not hold
   * (older than the run), kept while the run lasts for a copy of the
   * parent read before them (`unheldSummaries.ts`, by the rule of
   * `isLateSummary` in `messageRuns.ts`).
   */
  readonly unheldSummaries: UnheldSummaries;
  /**
   * The person's messages of this channel deleted in Zeke whose delete did
   * not reach Slack (a deleted message read with `slackNotSent`), by id.
   * The window lists them ("Not deleted in Slack"), with Try again, since a
   * deleted message shows nowhere else. Seeded from the cache's tombstones
   * when the channel opens (`Cache.slackNotDeleted`), then from what is
   * read (the catch-up of changes reads the stamp of a failed delete).
   */
  readonly slackNotDeleted: ReadonlyMap<string, SlackNotDeleted>;
  /**
   * The person's Try again presses of this stay whose outcome is not read
   * yet, by message id: the message's `change` at the press. A press while
   * one is out does nothing, and the window shows it pending, until a read
   * of the message with a larger `change` says how it went (or the call
   * failed at once).
   */
  readonly slackRetries: ReadonlyMap<string, number>;
  /**
   * Messages whose Try again went through this stay: read again with
   * nothing left that did not reach Slack. The window says "Sent to Slack."
   * where the line was, so the outcome is seen and heard.
   */
  readonly slackSent: ReadonlySet<string>;
  /**
   * What a notification's click asks the window to do once
   * (`revealMessage` in `messageLists.ts`); it goes with the channel.
   */
  readonly reveal: RevealMessageView | undefined;
}

export interface MessagesState {
  /** `undefined` when no channel is on screen. */
  readonly channel: ChannelMessages | undefined;
  /**
   * The thread open beside the main list, in the channel on screen; it
   * closes when the channel changes (see `openThread.ts`).
   */
  readonly thread: OpenThread | undefined;
  /** The number of the last load of any kind, to number the next one. */
  readonly lastLoad: number;
  /** The `clientMessageId` of each unsent message whose send is out. */
  readonly sending: ReadonlySet<string>;
  /** The accounts whose last send could not reach the server, until one gets an answer. */
  readonly offline: ReadonlySet<string>;
  /**
   * Each channel's largest position as far as the app has heard. Ahead of
   * the run's `last`, it is what `startCatchUp` loads up to. It forgets
   * the channels found gone.
   */
  readonly latestKnown: LatestKnown;
  /**
   * Each channel's latest change to existing messages as far as the app
   * has heard (see `latestKnown.ts`). Ahead of the channel on screen's
   * `changesKnown`, it is what the catch-up of changes reads up to.
   */
  readonly latestChanges: LatestKnown;
  /** The person's edits not saved yet, in any channel (`messageEdits.ts`). */
  readonly edits: MessageEdits;
  /** The person's deletes not done yet, in any channel (`messageDeletes.ts`). */
  readonly deletes: MessageDeletes;
  /**
   * The person's presses of reactions whose request is out, in any channel,
   * shown at once over the server's reactions (`messageReactions.ts`).
   */
  readonly reactionWishes: ReactionWishes;
  /** The person's presses of reactions that did not take, in any channel. */
  readonly reactionFailures: ReactionFailures;
  /**
   * The person's Remove preview and Show previews not answered yet or not
   * done, in any channel (`messageLinkPreviews.ts`).
   */
  readonly linkPreviewChanges: LinkPreviewChanges;
  /**
   * The tokens the server answered 401 for, which `followChannel` does not
   * load with and `Messages` does not send with by itself, each until the
   * server answers it again or `Accounts` confirms it (`confirmToken`).
   */
  readonly refusedTokens: ReadonlySet<string>;
  /**
   * The threads marked seen whose answer has not come yet, by
   * `threadMarkKey`: shown at once over the summaries (`threadSeen.ts`).
   */
  readonly threadMarks: ReadonlyMap<string, ThreadMark>;
  /**
   * The last reply sequence of each thread whose mark failed or came back
   * short, by `threadMarkKey`: not marked again at it until the next
   * trigger (`threadSeen.ts`).
   */
  readonly blockedThreadMarks: ReadonlyMap<string, number>;
  /**
   * Explicit follow/unfollow choices recorded during this session, by
   * `threadMarkKey`: remembered across closing and reopening a thread whose
   * parent has no replies yet (the server carries no `ThreadSummary` until
   * the first reply).
   */
  readonly threadFollowChoices: ReadonlyMap<string, boolean>;
  /**
   * Threads with an optimistic follow/unfollow request in flight, by
   * `threadMarkKey`, mapped to the highest confirmed `lastSeenSequence` heard
   * while pending (0 if none) so rollback never regresses confirmed reads.
   */
  readonly pendingThreadFollows: ReadonlyMap<string, number>;
  /** The open thread at the last settle (`settleThreadSeen`), to tell when another one opened. */
  readonly settledThread: string | undefined;
  readonly notice: string | null;
}

export const noMessages: MessagesState = {
  channel: undefined,
  thread: undefined,
  lastLoad: 0,
  sending: new Set(),
  offline: new Set(),
  latestKnown: new Map(),
  latestChanges: new Map(),
  edits: noEdits,
  deletes: noDeletes,
  reactionWishes: noReactionWishes,
  reactionFailures: noReactionFailures,
  linkPreviewChanges: noLinkPreviewChanges,
  refusedTokens: new Set(),
  threadMarks: new Map(),
  blockedThreadMarks: new Map(),
  threadFollowChoices: new Map(),
  pendingThreadFollows: new Map(),
  settledThread: undefined,
  notice: null,
};

/** The server answered 401 for `token`: `followChannel` stops loading with it. */
export const refuseToken = (state: MessagesState, token: string): MessagesState =>
  state.refusedTokens.has(token)
    ? state
    : { ...state, refusedTokens: new Set(state.refusedTokens).add(token) };

/**
 * `token` works again: `Accounts` confirmed it with the server after a 401
 * for it, or the server answered a load with it. It may be used again by
 * itself. The very same state for a token that is not refused.
 */
export const confirmToken = (state: MessagesState, token: string | undefined): MessagesState => {
  if (token === undefined || !state.refusedTokens.has(token)) {
    return state;
  }
  const refusedTokens = new Set(state.refusedTokens);
  refusedTokens.delete(token);
  return { ...state, refusedTokens };
};

/**
 * Message `messageId` as the state holds it for the channel on screen: in
 * the main list, else as the open thread's parent, else among its replies;
 * `undefined` when it holds none.
 */
export const heldMessage = (state: MessagesState, messageId: string) => {
  const { channel, thread } = state;
  return (
    channel?.messages.find((message) => message.id === messageId) ??
    (thread?.parent?.id === messageId ? thread.parent : undefined) ??
    thread?.replies.find((message) => message.id === messageId)
  );
};

/** Whether `key` is the channel on screen, whatever token it is loaded with. */
export const isOnScreen = (state: MessagesState, key: ChannelKey) =>
  state.channel !== undefined && isSameChannel(state.channel.target, key);

/** A file of a message the window shows, with the message's id and place in its channel. */
export interface HeldFile {
  readonly file: MessageFileView;
  readonly message: { readonly id: string; readonly sequence: number };
}

/**
 * The file `fileId` of message `messageId` as the state holds it, in the
 * main list or the open thread of `key`, the channel on screen; `undefined`
 * when the window cannot be showing it (another channel, a message not
 * loaded, a deleted one, a file it was not sent with). For the files of
 * messages (`messageFiles/`): the main process reads or saves only a file
 * the window shows.
 */
export const heldFileIn = (
  state: MessagesState,
  key: ChannelKey,
  messageId: string,
  fileId: string,
): HeldFile | undefined => {
  if (state.channel === undefined || !isOnScreen(state, key)) {
    return undefined;
  }
  // The channel's messages, then the open thread's, with no copy of either.
  const heldBy = (message: MessageViewEncoded): HeldFile | undefined => {
    if (message.id !== messageId || message.deleted) {
      return undefined;
    }
    const file = message.files?.find((candidate) => candidate.id === fileId);
    return file === undefined
      ? undefined
      : { file, message: { id: message.id, sequence: message.sequence } };
  };
  for (const message of state.channel.messages) {
    const held = heldBy(message);
    if (held !== undefined) {
      return held;
    }
  }
  const thread = state.thread;
  if (thread === undefined) {
    return undefined;
  }
  const inParent = thread.parent === undefined ? undefined : heldBy(thread.parent);
  if (inParent !== undefined) {
    return inParent;
  }
  for (const message of thread.replies) {
    const held = heldBy(message);
    if (held !== undefined) {
      return held;
    }
  }
  return undefined;
};

/**
 * `url` when it is a Slack address: `https:`, no user or password, on
 * `slack.com` or one of its subdomains, as `chat.getPermalink` answers.
 * The server keeps only such a permalink (`slackPermalinkOf` in the
 * server's `slackInbound.ts`); "Open in Slack" asks it again here, so it
 * opens Slack and nothing else, whatever a page held.
 */
export const slackPermalinkOf = (url: string): string | undefined =>
  slackFileLinkOf(url) ?? undefined;

/**
 * The Slack address of the Slack file at `position` of message
 * `messageId`, for its card's "Open in Slack", as the state holds it in
 * the main list or the open thread of `key`, the channel on screen;
 * `undefined` when the window cannot be showing it (another channel, a
 * message not loaded, a deleted one, no Slack file there) or it has none.
 * The window names the message and the position, never the address.
 */
export const heldSlackFileLinkIn = (
  state: MessagesState,
  key: ChannelKey,
  messageId: string,
  position: number,
): string | undefined => {
  if (state.channel === undefined || !isOnScreen(state, key)) {
    return undefined;
  }
  const message = heldMessage(state, messageId);
  if (message === undefined || message.deleted) {
    return undefined;
  }
  return message.slackFiles?.find((file) => file.position === position)?.link ?? undefined;
};

/** A Slack file left in Slack that the window shows with Download, and its message. */
export interface HeldSlackFile {
  readonly name: string;
  /** Slack's word for its size when the message was written; `null` when it gave none. */
  readonly size: number | null;
  readonly message: { readonly id: string };
}

/**
 * The Slack file at `position` of message `messageId` when its card offers
 * Download: left in Slack and `downloadable`, of a message not deleted in
 * the main list or the open thread of `key`, the channel on screen;
 * `undefined` otherwise. For `MessageFiles.downloadSlackFile`, which saves
 * only a file the window shows that way. The window names the message and
 * the position, never a name or an address.
 */
export const heldSlackFileIn = (
  state: MessagesState,
  key: ChannelKey,
  messageId: string,
  position: number,
): HeldSlackFile | undefined => {
  if (state.channel === undefined || !isOnScreen(state, key)) {
    return undefined;
  }
  const message = heldMessage(state, messageId);
  if (message === undefined || message.deleted) {
    return undefined;
  }
  const file = message.slackFiles?.find((candidate) => candidate.position === position);
  if (file === undefined || file.state !== "in-slack" || !file.downloadable) {
    return undefined;
  }
  return { name: file.name, size: file.size, message: { id: message.id } };
};

/**
 * Whether the window shows the preview at `position` of message
 * `messageId` with a `picture` the server may serve (`hasImage`,
 * `hasIcon`), in the main list or the open thread of `key`, the channel on
 * screen: the main process fetches a preview's picture only for a card the
 * window draws. Answers the preview's link and the message's change,
 * which together name the picture (an edit can give the position another
 * link, and a page read again stamps the message), or `undefined`. No
 * request.
 */
export const heldLinkPreviewIn = (
  state: MessagesState,
  key: ChannelKey,
  messageId: string,
  position: number,
  picture: "image" | "icon",
): { readonly url: string; readonly change: number } | undefined => {
  if (state.channel === undefined || !isOnScreen(state, key)) {
    return undefined;
  }
  const message = heldMessage(state, messageId);
  if (message === undefined || message.deleted) {
    return undefined;
  }
  const preview = message.linkPreviews?.find((candidate) => candidate.position === position);
  return preview !== undefined &&
    preview.state === "ready" &&
    (picture === "image" ? preview.hasImage : preview.hasIcon)
    ? { url: preview.url, change: message.change }
    : undefined;
};

/**
 * The Slack address of message `messageId` for "Open in Slack", as the
 * state holds it in the main list or the open thread of `key`, the
 * channel on screen; `undefined` when the window cannot be showing it
 * (another channel, a message not loaded, a deleted one) or it has none.
 * The window names the message, never the address.
 */
export const heldOpenInSlackIn = (
  state: MessagesState,
  key: ChannelKey,
  messageId: string,
): string | undefined => {
  if (state.channel === undefined || !isOnScreen(state, key)) {
    return undefined;
  }
  const message = heldMessage(state, messageId);
  return message === undefined || message.deleted ? undefined : message.openInSlack;
};

/**
 * The Slack authors with a picture among `messages`, by Slack person id,
 * worked out once per list: the state replaces a list whenever it
 * changes, so a list already seen answers from {@link picturedAuthorsByList}.
 */
const picturedAuthorsByList = new WeakMap<ReadonlyArray<MessageViewEncoded>, ReadonlySet<string>>();

const hasSlackPicture = (
  message: MessageViewEncoded,
): message is MessageViewEncoded & {
  readonly slackAuthor: NonNullable<MessageViewEncoded["slackAuthor"]>;
} => !message.deleted && message.slackAuthor !== undefined && message.slackAuthor.hasPicture;

/**
 * The Slack people among `message`'s thread's recent repliers
 * (`slack:<slackPersonId>`) who have a picture: the reply line draws them
 * beside the message, so their pictures are served as its author's are.
 */
const slackRepliersWithPictures = (message: MessageViewEncoded): ReadonlyArray<string> =>
  (message.thread?.recentRepliers ?? []).flatMap((replier) => {
    const slackPersonId = slackReplierPersonId(replier.userId);
    return slackPersonId === null || replier.hasPicture !== true ? [] : [slackPersonId];
  });

const picturedAuthorsOf = (messages: ReadonlyArray<MessageViewEncoded>): ReadonlySet<string> => {
  const known = picturedAuthorsByList.get(messages);
  if (known !== undefined) {
    return known;
  }
  const authors = new Set<string>();
  for (const message of messages) {
    if (hasSlackPicture(message)) {
      authors.add(message.slackAuthor.slackPersonId);
    }
    for (const replier of slackRepliersWithPictures(message)) {
      authors.add(replier);
    }
  }
  picturedAuthorsByList.set(messages, authors);
  return authors;
};

/**
 * Whether a message the window shows, in the main list or the open thread
 * of the channel on screen through `accountId` in `workspaceId`, has the
 * Slack author `slackPersonId` with a picture, or names them with one
 * among its thread's recent repliers: the main process serves a
 * Slack picture (`slackPictures/`) only for an author the window shows.
 * Each `<img>` asks on every draw, so it is a lookup in an index of each
 * list ({@link picturedAuthorsOf}), not a walk of the messages.
 */
export const heldSlackAuthorIn = (
  state: MessagesState,
  accountId: string,
  workspaceId: string,
  slackPersonId: string,
): boolean => {
  const channel = state.channel;
  if (
    channel === undefined ||
    channel.target.accountId !== accountId ||
    channel.target.workspaceId !== workspaceId
  ) {
    return false;
  }
  const thread = state.thread;
  return (
    picturedAuthorsOf(channel.messages).has(slackPersonId) ||
    (thread !== undefined &&
      ((thread.parent !== undefined && namesWithPicture(thread.parent, slackPersonId)) ||
        picturedAuthorsOf(thread.replies).has(slackPersonId)))
  );
};

/**
 * Whether the open thread's parent shows `slackPersonId` with a picture:
 * as its author, or among its thread's recent repliers.
 */
const namesWithPicture = (parent: MessageViewEncoded, slackPersonId: string) =>
  (hasSlackPicture(parent) && parent.slackAuthor.slackPersonId === slackPersonId) ||
  slackRepliersWithPictures(parent).includes(slackPersonId);

/**
 * The sequences of `key`'s messages the state found deleted (`dropped`),
 * while it is the channel on screen; none otherwise. A delete is final, so
 * the cache may count them as deleted in any later write of the channel
 * (`Cache.saveChanges`).
 */
export const droppedSequencesOf = (state: MessagesState, key: ChannelKey): ReadonlySet<number> =>
  state.channel !== undefined && isOnScreen(state, key)
    ? new Set(state.channel.dropped.keys())
    : new Set();

/**
 * Whether `key` is still the channel on screen, loaded with `token`: an
 * action's follow-up applies only then.
 */
export const isTarget = (state: MessagesState, key: ChannelKey, token: string) =>
  isOnScreen(state, key) && state.channel?.target.token === token;

/** The state with `clientMessageId`'s send out (`sending`), or no longer out. */
export const markSending = (
  state: MessagesState,
  clientMessageId: string,
  sending: boolean,
): MessagesState => {
  if (state.sending.has(clientMessageId) === sending) {
    return state;
  }
  const next = new Set(state.sending);
  if (sending) {
    next.add(clientMessageId);
  } else {
    next.delete(clientMessageId);
  }
  return { ...state, sending: next };
};

/** The state with `accountId` counted as offline for sending, or no longer. */
export const markOffline = (
  state: MessagesState,
  accountId: string,
  offline: boolean,
): MessagesState => {
  if (state.offline.has(accountId) === offline) {
    return state;
  }
  const next = new Set(state.offline);
  if (offline) {
    next.add(accountId);
  } else {
    next.delete(accountId);
  }
  return { ...state, offline: next };
};

/** A deleted message of the person's whose delete did not reach Slack. */
export interface SlackNotDeleted {
  /** When it was sent, for "sent yesterday at 14:05". */
  readonly sentAt: string;
  /** Why (`Message.slackNotSentReason`), `null` for no reason known. */
  readonly reason: string | null;
  /** Its Try again went through: the window says "Deleted in Slack." until the channel changes. */
  readonly done: boolean;
}

/** What a channel's Slack lines hold (see `ChannelMessages`). */
export type SlackLines = Pick<ChannelMessages, "slackNotDeleted" | "slackRetries" | "slackSent">;

export const noSlackLines: SlackLines = {
  slackNotDeleted: new Map(),
  slackRetries: new Map(),
  slackSent: new Set(),
};

/**
 * `lines` after reading `messages`: a deleted message read with
 * `slackNotSent` joins "Not deleted in Slack" (or takes its new reason).
 * A press of Try again ends once its message is read with a larger
 * `change` than at the press and nothing of it is still on its way
 * (`slackPending`): as sent ("Sent to Slack.", "Deleted in Slack.") when
 * nothing failed either. Try again's own stamp reads pending, so the press
 * waits for the next stamp, which the job's end makes. Any other read of a
 * listed message leaves the list. The same object when nothing changes.
 */
export const withSlackReads = (lines: SlackLines, messages: ReadonlyArray<Message>): SlackLines => {
  let notDeleted: Map<string, SlackNotDeleted> | undefined;
  let retries: Map<string, number> | undefined;
  let sent: Set<string> | undefined;
  for (const message of messages) {
    const deleted = message.deletedAt !== undefined && message.deletedAt !== null;
    const notSent = message.slackNotSent === true;
    const pending = message.slackPending === true;
    const reason = message.slackNotSentReason ?? null;
    const change = message.change ?? 0;
    const pressedAt = (retries ?? lines.slackRetries).get(message.id);
    const settled = pressedAt !== undefined && change > pressedAt && !pending;
    if (pressedAt !== undefined && change > pressedAt) {
      retries ??= new Map(lines.slackRetries);
      if (pending) {
        // Still on its way: the next stamp says how it went.
        retries.set(message.id, change);
      } else {
        retries.delete(message.id);
        if (!notSent && !deleted) {
          sent ??= new Set(lines.slackSent);
          sent.add(message.id);
        }
      }
    }
    const held = (notDeleted ?? lines.slackNotDeleted).get(message.id);
    if (deleted && notSent) {
      if (held === undefined || held.reason !== reason || held.done) {
        notDeleted ??= new Map(lines.slackNotDeleted);
        notDeleted.set(message.id, {
          sentAt: DateTime.formatIso(message.createdAt),
          reason,
          done: false,
        });
      }
    } else if (held !== undefined && !held.done && !pending) {
      notDeleted ??= new Map(lines.slackNotDeleted);
      if (settled && deleted) {
        notDeleted.set(message.id, { ...held, done: true });
      } else {
        notDeleted.delete(message.id);
      }
    }
  }
  return notDeleted === undefined && retries === undefined && sent === undefined
    ? lines
    : {
        slackNotDeleted: notDeleted ?? lines.slackNotDeleted,
        slackRetries: retries ?? lines.slackRetries,
        slackSent: sent ?? lines.slackSent,
      };
};
