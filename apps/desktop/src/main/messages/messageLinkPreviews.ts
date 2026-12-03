import type {
  ChannelMessagesViewEncoded,
  LinkPreviewChangeView,
  LinkPreviewProblem,
  MessageViewEncoded,
} from "@zeke/shared";
import { type ChannelKey, channelKeyText, isSameChannel } from "../channelKey.ts";
import type { LinkPreviewChangeFailure } from "../ServerApi.ts";
import { classifyMessageChangeFailure } from "./messageEdits.ts";

/**
 * The rules of the author's Remove preview and Show previews, as pure
 * functions over {@link LinkPreviewChanges}. `Messages.ts` keeps them in
 * its state, runs these, and sends the requests they return; the server's
 * rules are the header of `packages/db/src/linkPreviews.ts`.
 *
 * - A change needs the server, as a reaction does: never queued on this
 *   computer. With no connection it fails at once (`offline`).
 * - A removed card goes at once: while a Remove preview of a link is out
 *   or waiting, the view leaves that link's preview out of the message
 *   ({@link withRemovalsShown}), applied when the view is built and never
 *   stored, so the server's answer, or any read meanwhile, takes over.
 *   Show previews shows nothing until it is answered: the app does not
 *   hold the previews the server leaves out.
 * - One request is out per message at a time; a newer press waits behind
 *   it, in order, and goes when it answers, after a failure too (the
 *   failed request may have reached the server; both are idempotent).
 * - The answer carries the message as the server has it now: it replaces
 *   the message in the same step that ends the request. A failure leaves a
 *   line to show, with Try again and Dismiss, until a newer press of that
 *   message; a message gone (404) ends it with none.
 * - A failure is classified in one place ({@link classifyLinkPreviewFailure}).
 */

/** What the person asked: hide the preview of one link, or bring back every one removed. */
export type LinkPreviewAction =
  { readonly kind: "remove"; readonly url: string } | { readonly kind: "show" };

/** The changes of one message: the request out, those waiting, and the last failure. */
export interface LinkPreviewChange {
  readonly key: ChannelKey;
  readonly messageId: string;
  readonly out: LinkPreviewAction | undefined;
  readonly waiting: ReadonlyArray<LinkPreviewAction>;
  readonly failed:
    { readonly action: LinkPreviewAction; readonly problem: LinkPreviewProblem } | undefined;
}

/** The changes, by {@link linkPreviewChangeKeyOf}: one entry per message. */
export type LinkPreviewChanges = ReadonlyMap<string, LinkPreviewChange>;

export const noLinkPreviewChanges: LinkPreviewChanges = new Map();

/** The key of one message's changes: ids hold no space. */
export const linkPreviewChangeKeyOf = (key: ChannelKey, messageId: string) =>
  `${channelKeyText(key)} ${messageId}`;

/** A request to send: `action` on `messageId` in `key`. */
export interface LinkPreviewRequest {
  readonly key: ChannelKey;
  readonly messageId: string;
  readonly action: LinkPreviewAction;
}

const sameAction = (left: LinkPreviewAction, right: LinkPreviewAction) =>
  left.kind === right.kind &&
  (left.kind === "show" || (right.kind === "remove" && left.url === right.url));

const withEntry = (
  changes: LinkPreviewChanges,
  entryKey: string,
  entry: LinkPreviewChange | undefined,
): LinkPreviewChanges => {
  const next = new Map(changes);
  if (entry === undefined) {
    next.delete(entryKey);
  } else {
    next.set(entryKey, entry);
  }
  return next;
};

/**
 * The person pressed `action` on their message `messageId`: the request to
 * send now, if none is out for the message; with one out, it waits (the
 * same press waiting already adds nothing). An earlier failure of the
 * message is dropped either way.
 */
export const startLinkPreviewChange = (
  changes: LinkPreviewChanges,
  key: ChannelKey,
  messageId: string,
  action: LinkPreviewAction,
): readonly [LinkPreviewRequest | undefined, LinkPreviewChanges] => {
  const entryKey = linkPreviewChangeKeyOf(key, messageId);
  const known = changes.get(entryKey);
  if (known?.out !== undefined) {
    const waits =
      sameAction(known.out, action) || known.waiting.some((other) => sameAction(other, action));
    return [
      undefined,
      withEntry(changes, entryKey, {
        ...known,
        waiting: waits ? known.waiting : [...known.waiting, action],
        failed: undefined,
      }),
    ];
  }
  return [
    { key, messageId, action },
    withEntry(changes, entryKey, { key, messageId, out: action, waiting: [], failed: undefined }),
  ];
};

/** What the server answered a change, as far as the rules care. */
export type LinkPreviewOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "gone" }
  | { readonly kind: "failed"; readonly problem: LinkPreviewProblem };

/**
 * The answer to the request `sent` came. Gone: the message's changes end
 * with nothing to show. Otherwise the next press waiting goes now, and a
 * failure is kept to show. Nothing for a message whose request out is not
 * `sent`.
 */
export const finishLinkPreviewChange = (
  changes: LinkPreviewChanges,
  sent: LinkPreviewRequest,
  outcome: LinkPreviewOutcome,
): readonly [LinkPreviewRequest | undefined, LinkPreviewChanges] => {
  const entryKey = linkPreviewChangeKeyOf(sent.key, sent.messageId);
  const known = changes.get(entryKey);
  if (known?.out === undefined || !sameAction(known.out, sent.action)) {
    return [undefined, changes];
  }
  if (outcome.kind === "gone") {
    return [undefined, withEntry(changes, entryKey, undefined)];
  }
  const failed =
    outcome.kind === "failed" ? { action: sent.action, problem: outcome.problem } : undefined;
  const [next, ...rest] = known.waiting;
  if (next !== undefined) {
    return [
      { key: sent.key, messageId: sent.messageId, action: next },
      withEntry(changes, entryKey, { ...known, out: next, waiting: rest, failed }),
    ];
  }
  return [
    undefined,
    withEntry(
      changes,
      entryKey,
      failed === undefined ? undefined : { ...known, out: undefined, waiting: [], failed },
    ),
  ];
};

/** Try again: the failed press of `messageId` as a new press. Nothing for none. */
export const retryLinkPreviewChange = (
  changes: LinkPreviewChanges,
  key: ChannelKey,
  messageId: string,
): readonly [LinkPreviewRequest | undefined, LinkPreviewChanges] => {
  const failed = changes.get(linkPreviewChangeKeyOf(key, messageId))?.failed;
  return failed === undefined
    ? [undefined, changes]
    : startLinkPreviewChange(changes, key, messageId, failed.action);
};

/** Dismiss: drops the failure of `messageId`, and the entry with it when nothing else is left. */
export const dismissLinkPreviewFailure = (
  changes: LinkPreviewChanges,
  key: ChannelKey,
  messageId: string,
): LinkPreviewChanges => {
  const entryKey = linkPreviewChangeKeyOf(key, messageId);
  const known = changes.get(entryKey);
  if (known?.failed === undefined) {
    return changes;
  }
  return withEntry(
    changes,
    entryKey,
    known.out === undefined ? undefined : { ...known, failed: undefined },
  );
};

/** Whether a change's request is out in channel `key`. */
export const hasLinkPreviewChangeOut = (changes: LinkPreviewChanges, key: ChannelKey) =>
  [...changes.values()].some((entry) => entry.out !== undefined && isSameChannel(entry.key, key));

/**
 * The changes of the accounts `accountIds` only: an account that signed
 * out or was removed keeps none. The very same map when that drops none.
 */
export const keepLinkPreviewChangesOf = (
  changes: LinkPreviewChanges,
  accountIds: ReadonlySet<string>,
): LinkPreviewChanges => {
  const kept = [...changes].filter(([, entry]) => accountIds.has(entry.key.accountId));
  return kept.length === changes.size ? changes : new Map(kept);
};

/**
 * The changes with those of messages `messageIds` of `key` dropped (the
 * messages left the views: deleted). The very same map when that drops
 * nothing.
 */
export const withoutLinkPreviewChangesOf = (
  changes: LinkPreviewChanges,
  key: ChannelKey,
  messageIds: ReadonlySet<string>,
): LinkPreviewChanges => {
  if (messageIds.size === 0 || changes.size === 0) {
    return changes;
  }
  const kept = [...changes].filter(
    ([, entry]) => !(isSameChannel(entry.key, key) && messageIds.has(entry.messageId)),
  );
  return kept.length === changes.size ? changes : new Map(kept);
};

/** The changes of channel `key`, as the window gets them: missing for none. */
export const linkPreviewChangesForView = (
  changes: LinkPreviewChanges,
  key: ChannelKey,
): Pick<ChannelMessagesViewEncoded, "linkPreviewChanges"> => {
  const shown = [...changes.values()]
    .filter((entry) => isSameChannel(entry.key, key))
    .flatMap((entry): ReadonlyArray<LinkPreviewChangeView> => {
      if (entry.out !== undefined) {
        const last = entry.waiting.at(-1) ?? entry.out;
        return [{ messageId: entry.messageId, action: last.kind, status: "out" as const }];
      }
      return entry.failed === undefined
        ? []
        : [
            {
              messageId: entry.messageId,
              action: entry.failed.action.kind,
              status: "failed" as const,
              problem: entry.failed.problem,
            },
          ];
    });
  return shown.length === 0 ? {} : { linkPreviewChanges: shown };
};

/** The links whose preview `entry` is removing (out or waiting), none after a Show previews still to go. */
const removingUrlsOf = (entry: LinkPreviewChange): ReadonlySet<string> => {
  const urls = new Set<string>();
  for (const action of entry.out === undefined ? entry.waiting : [entry.out, ...entry.waiting]) {
    if (action.kind === "remove") {
      urls.add(action.url);
    } else {
      urls.clear();
    }
  }
  return urls;
};

/** `message` without the previews of `urls`; `message` itself when that drops none. */
const messageWithout = (
  message: MessageViewEncoded,
  urls: ReadonlySet<string>,
): MessageViewEncoded => {
  const previews = message.linkPreviews;
  if (previews === undefined || !previews.some((preview) => urls.has(preview.url))) {
    return message;
  }
  const kept = previews.filter((preview) => !urls.has(preview.url));
  const { linkPreviews: _dropped, ...rest } = message;
  // The card the person removed comes back with "Show previews" at once.
  return {
    ...rest,
    ...(kept.length === 0 ? {} : { linkPreviews: kept }),
    linkPreviewsRemoved: true,
  };
};

/**
 * The messages of channel `key` (the main list, the open thread's parent
 * and replies) with the cards being removed left out. The very same
 * values when no change of the channel removes one: a list is walked only
 * while a removal of the channel is out or waiting.
 */
export const withRemovalsShown = <
  Shown extends {
    readonly messages: ReadonlyArray<MessageViewEncoded>;
    readonly parent: MessageViewEncoded | undefined;
    readonly replies: ReadonlyArray<MessageViewEncoded>;
  },
>(
  changes: LinkPreviewChanges,
  key: ChannelKey,
  shown: Shown,
): Shown => {
  const removing = new Map<string, ReadonlySet<string>>();
  for (const entry of changes.values()) {
    if (isSameChannel(entry.key, key)) {
      const urls = removingUrlsOf(entry);
      if (urls.size > 0) {
        removing.set(entry.messageId, urls);
      }
    }
  }
  if (removing.size === 0) {
    return shown;
  }
  const apply = (message: MessageViewEncoded) => {
    const urls = removing.get(message.id);
    return urls === undefined ? message : messageWithout(message, urls);
  };
  const applyAll = (list: ReadonlyArray<MessageViewEncoded>) =>
    list.some((message) => removing.has(message.id)) ? list.map(apply) : list;
  return {
    ...shown,
    messages: applyAll(shown.messages),
    parent: shown.parent === undefined ? undefined : apply(shown.parent),
    replies: applyAll(shown.replies),
  };
};

/** `message` without its previews; `message` itself when it has none. */
const messageWithoutPreviews = (message: MessageViewEncoded): MessageViewEncoded => {
  if (message.linkPreviews === undefined && message.linkPreviewsRemoved === undefined) {
    return message;
  }
  const { linkPreviews: _previews, linkPreviewsRemoved: _removed, ...rest } = message;
  return rest;
};

/**
 * The messages (the main list, the open thread's parent and replies)
 * with no previews, for a workspace whose "Show link previews" is off:
 * the window draws no card and offers no preview item, cached ones
 * included, and nothing is deleted. A list is copied only when one of
 * its messages has previews.
 */
export const withoutLinkPreviews = <
  Shown extends {
    readonly messages: ReadonlyArray<MessageViewEncoded>;
    readonly parent: MessageViewEncoded | undefined;
    readonly replies: ReadonlyArray<MessageViewEncoded>;
  },
>(
  shown: Shown,
): Shown => {
  const strip = (list: ReadonlyArray<MessageViewEncoded>) =>
    list.some((message) => messageWithoutPreviews(message) !== message)
      ? list.map(messageWithoutPreviews)
      : list;
  return {
    ...shown,
    messages: strip(shown.messages),
    parent: shown.parent === undefined ? undefined : messageWithoutPreviews(shown.parent),
    replies: strip(shown.replies),
  };
};

/**
 * What a failed change means, as for a reaction (`classifyReactionFailure`):
 * `failed` with the problem, `sign-in` (the token goes to `Accounts`),
 * `gone` (the message is not a message of this channel any more: its
 * changes end with nothing to show, and the changes are caught up so the
 * row leaves), or `place-gone` (the channel or workspace is gone for the
 * person).
 */
export type LinkPreviewFailureOutcome =
  | { readonly kind: "failed"; readonly problem: LinkPreviewProblem }
  | { readonly kind: "sign-in" }
  | { readonly kind: "gone" }
  | { readonly kind: "place-gone" };

export const classifyLinkPreviewFailure = (
  failure: LinkPreviewChangeFailure,
): LinkPreviewFailureOutcome => {
  const outcome = classifyMessageChangeFailure(failure);
  if (outcome.kind !== "failed") {
    return outcome;
  }
  // The server refuses with `linkPreviewRefusals`; a Slack account is never asked for.
  return {
    kind: "failed",
    problem: outcome.problem === "slack-account" ? "not-allowed" : outcome.problem,
  };
};
