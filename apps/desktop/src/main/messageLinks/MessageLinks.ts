import {
  type MessageLinkTarget,
  messageLinkOf,
  readMessageLink,
} from "@zeke/shared/messagePermalinks";
import { type DocLinkTarget, readDocLink } from "@zeke/shared/docPermalinks";
import { Context, Effect, Layer, Result } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import type { ChannelKey } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { Clipboard } from "../members/Members.ts";
import { Messages, notices } from "../messages/Messages.ts";
import { PlaceListener } from "../PlaceListener.ts";
import { Notifications } from "../notifications/Notifications.ts";
import { activeAccountIdOf } from "../workspaces/workspaceLists.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";

/**
 * Message links (`messagePermalinks.ts` in `@zeke/shared`): "Copy link" on
 * a message, and a message link clicked inside a message, which opens the
 * message in the app rather than in the browser.
 *
 * Only a link on this run's own server origin is taken (every account of
 * a run is on one server, `serverAddress.ts`). It opens in the active
 * account, and only in a workspace in its rail: the ids in a link are a
 * place to look, never trusted. Then it goes the way a notification's
 * click does (`Notifications.openMessage`): the workspace, the channel
 * once the list on screen holds it, the message brought into view. A
 * channel not in the person's list is then viewed, as Browse views a
 * public one, once the public channels are loaded (`viewNotListed`); the
 * server decides who may read it. A link to a workspace the account is
 * not in shows one plain notice (which names another account as a place
 * it may be, when there is one) and opens nothing; so does a channel the
 * person cannot view (a private one they are not in, one gone, any for a
 * guest). A message no longer there is simply not found.
 *
 * A doc's link (`docPermalinks.ts`) goes by the same two rules, then the
 * window shows the doc (`PlaceListener`) as a press on it in Docs would:
 * the server decides whether this person may open it, and what the page
 * says when they may not is the same for a doc that is not there.
 *
 * Nothing here logs a link or an id.
 */

export interface MessageLinksSettings {
  /** This run's server origin; `undefined` when it talks to none, and no link is ours. */
  readonly serverAddress: string | undefined;
}

export const makeMessageLinks = (settings: MessageLinksSettings) =>
  Effect.gen(function* () {
    const workspaces = yield* Workspaces;
    const accounts = yield* Accounts;
    const notifications = yield* Notifications;
    const channels = yield* Channels;
    const messages = yield* Messages;
    const clipboard = yield* Clipboard;
    const places = yield* PlaceListener;
    // Opens run in the layer's scope: the window's call answers at once.
    const scope = yield* Effect.scope;
    const { serverAddress } = settings;
    let attempts = 0;

    /**
     * Views channel `key`, which is not in the person's list, and brings
     * message `messageId` into view; or shows one notice when it cannot
     * be viewed. A newer link or notification open, or the person choosing
     * another place while the public channels load, drops it quietly.
     */
    const viewNotListed = (
      key: ChannelKey,
      messageId: string,
      isStillLatest: Effect.Effect<boolean>,
      attempt: number,
    ) =>
      Effect.gen(function* () {
        const isCurrent = Effect.gen(function* () {
          if (attempt !== attempts) {
            return false;
          }
          return yield* isStillLatest;
        });
        if (!(yield* isCurrent)) {
          return;
        }
        const before = (yield* channels.onScreen)?.channelId;
        yield* channels.browse(key.accountId, key.workspaceId);
        const selected = (yield* workspaces.view).selected;
        if (
          !(yield* isCurrent) ||
          selected?.accountId !== key.accountId ||
          selected.workspaceId !== key.workspaceId ||
          (yield* channels.onScreen)?.channelId !== before
        ) {
          return;
        }
        if (yield* channels.viewChannel(key.accountId, key.workspaceId, key.channelId)) {
          yield* messages.revealMessage(key, messageId);
          return;
        }
        yield* Effect.logWarning(
          "A message link names a channel that could not be opened; nothing was opened.",
        );
        yield* messages.showNotice(notices.messageLinkNotOpened);
      });

    /**
     * The active account when it is in `workspaceId`; else the one notice a
     * link to `what` shows, and `null`.
     */
    const accountIn = (workspaceId: string, what: "message" | "doc") =>
      Effect.gen(function* () {
        const view = yield* workspaces.view;
        const accountId = activeAccountIdOf(view);
        const inRail =
          accountId !== null &&
          view.accounts.some(
            (list) =>
              list.accountId === accountId &&
              list.workspaces.some((workspace) => workspace.id === workspaceId),
          );
        if (inRail) {
          return accountId;
        }
        yield* Effect.logWarning(
          `A ${what} link names a workspace the active account is not in; nothing was opened.`,
        );
        // The workspaces view holds only the active account's list, so
        // another account's workspaces are not known here.
        const signedIn = (yield* accounts.view).accounts.filter(
          (account) => account.status !== "signed-out",
        );
        const sentence =
          what === "message"
            ? ([notices.messageLinkNotOpened, notices.messageLinkNotOpenedAccounts] as const)
            : ([notices.docLinkNotOpened, notices.docLinkNotOpenedAccounts] as const);
        yield* messages.showNotice(sentence[signedIn.length > 1 ? 1 : 0]);
        return null;
      });

    /** Shows the doc `target` names in the window: answers that its link was taken. */
    const openDoc = ({ workspaceId, docId }: DocLinkTarget) =>
      Effect.gen(function* () {
        // A message's open still under way must not take the window back.
        attempts += 1;
        const accountId = yield* accountIn(workspaceId, "doc");
        if (accountId !== null) {
          yield* workspaces.select(accountId, workspaceId);
          yield* places.opened({ accountId, workspaceId, place: { kind: "doc", docId } });
        }
        return true;
      });

    /** Takes `url` when it links to a message or a doc of this server: answers whether it did. */
    const open = (url: string) =>
      Effect.gen(function* () {
        if (serverAddress === undefined) {
          return false;
        }
        const doc = readDocLink(url, serverAddress);
        if (doc !== undefined) {
          return yield* openDoc(doc);
        }
        const target = readMessageLink(url, serverAddress);
        if (target === undefined) {
          return false;
        }
        attempts += 1;
        const attempt = attempts;
        const accountId = yield* accountIn(target.workspaceId, "message");
        if (accountId === null) {
          return true;
        }
        const key = { accountId, workspaceId: target.workspaceId, channelId: target.channelId };
        yield* Effect.forkIn(
          Effect.gen(function* () {
            if (attempt !== attempts) {
              return;
            }
            const outcome = yield* notifications.openMessage({
              key,
              messageId: target.messageId,
              threadParentId: null,
            });
            if (outcome.kind === "notListed") {
              yield* viewNotListed(key, target.messageId, outcome.isStillLatest, attempt);
            }
          }),
          scope,
        );
        return true;
      });

    /** "Copy link": puts message `target`'s link on the clipboard; answers whether it did. */
    const copy = (target: MessageLinkTarget) =>
      Effect.gen(function* () {
        const link = serverAddress === undefined ? undefined : messageLinkOf(serverAddress, target);
        if (link === undefined) {
          yield* Effect.logWarning("A message link could not be made; nothing was copied.");
          return false;
        }
        const copied = yield* clipboard.writeText(link).pipe(Effect.result);
        if (Result.isFailure(copied)) {
          yield* Effect.logWarning("Copying a message link failed.");
          return false;
        }
        return true;
      });

    return MessageLinks.of({ open, copy });
  });

export class MessageLinks extends Context.Service<
  MessageLinks,
  {
    /**
     * Opens `url` in the app when it links to a message or a doc of this server, and
     * answers whether it took it; any other link is left to the browser.
     */
    open(url: string): Effect.Effect<boolean>;
    /** Puts the link to message `target` on the clipboard; answers whether it did. */
    copy(target: MessageLinkTarget): Effect.Effect<boolean>;
  }
>()("@zeke/desktop/MessageLinks") {
  static readonly layer = (settings: MessageLinksSettings) =>
    Layer.effect(MessageLinks, makeMessageLinks(settings));
}
