import {
  type MessageLinkTarget,
  messageLinkOf,
  readMessageLink,
} from "@zeke/shared/messagePermalinks";
import { Context, Effect, Layer, Result } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { Clipboard } from "../members/Members.ts";
import { Messages, notices } from "../messages/Messages.ts";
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
 * once the list on screen holds it, the message brought into view. A link
 * to a workspace the account is not in shows one plain notice (which
 * names another account as a place it may be, when there is one) and
 * opens nothing; a channel the person cannot see never appears in their list,
 * so it opens nothing, and a message no longer there is simply not found.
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
    const messages = yield* Messages;
    const clipboard = yield* Clipboard;
    const { serverAddress } = settings;

    /** Takes `url` when it is a message link of this server: answers whether it did. */
    const open = (url: string) =>
      Effect.gen(function* () {
        const target =
          serverAddress === undefined ? undefined : readMessageLink(url, serverAddress);
        if (target === undefined) {
          return false;
        }
        const view = yield* workspaces.view;
        const accountId = activeAccountIdOf(view);
        const inRail =
          accountId !== null &&
          view.accounts.some(
            (list) =>
              list.accountId === accountId &&
              list.workspaces.some((workspace) => workspace.id === target.workspaceId),
          );
        if (accountId === null || !inRail) {
          yield* Effect.logWarning(
            "A message link names a workspace the active account is not in; nothing was opened.",
          );
          // The workspaces view holds only the active account's list, so
          // another account's workspaces are not known here.
          const signedIn = (yield* accounts.view).accounts.filter(
            (account) => account.status !== "signed-out",
          );
          yield* messages.showNotice(
            signedIn.length > 1
              ? notices.messageLinkNotOpenedAccounts
              : notices.messageLinkNotOpened,
          );
          return true;
        }
        yield* notifications.openMessage({
          key: { accountId, workspaceId: target.workspaceId, channelId: target.channelId },
          messageId: target.messageId,
          threadParentId: null,
        });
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
     * Opens `url` in the app when it is a message link of this server, and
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
