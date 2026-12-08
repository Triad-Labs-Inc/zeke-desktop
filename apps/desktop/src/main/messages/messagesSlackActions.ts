import { ChannelArchived, NotSignedIn, WorkspaceActionNotAllowed } from "@zeke/shared";
import { archivedChannelRefusal } from "@zeke/shared/workspacePermissions";
import { safeLinkUrl } from "@zeke/shared/messageLinks";
import { slackFileLinkOf } from "@zeke/shared/slackFiles";
import { Effect, Ref, Result } from "effect";
import type { Accounts, SystemBrowser } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ServerApi } from "../ServerApi.ts";
import { refusalSentence } from "../serverRefusals.ts";
import {
  heldMessage,
  heldOpenInSlackIn,
  heldSlackFileLinkIn,
  isOnScreen,
  type MessagesState,
  slackPermalinkOf,
} from "./messagesState.ts";

/**
 * Opening safe message/Slack links in the system browser and retrying a
 * Slack sync write (`retrySlackSync`). Built inside `Messages` over its
 * state.
 */
export const makeMessagesSlackActions = (deps: {
  readonly state: Ref.Ref<MessagesState>;
  readonly setNotice: (notice: string | null) => Effect.Effect<void>;
  readonly settleAndPublish: Effect.Effect<void>;
  readonly accounts: Accounts["Service"];
  readonly server: ServerApi["Service"];
  readonly browser: SystemBrowser["Service"];
  readonly checkAccountsLater: Effect.Effect<void>;
  readonly notices: {
    readonly linkNotOpened: string;
    readonly slackRetryNotSent: string;
  };
}) => {
  const {
    state,
    setNotice,
    settleAndPublish,
    accounts,
    server,
    browser,
    checkAccountsLater,
    notices,
  } = deps;

  const openLink = (url: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      // The window drew the link only if the rule allowed it, but the window
      // is not trusted, so the rule is asked again here.
      const safeUrl = safeLinkUrl(url);
      if (safeUrl === undefined) {
        yield* Effect.logWarning(
          "The window asked to open a link that is not allowed; nothing was opened.",
        );
        return;
      }
      const opened = yield* browser.open(safeUrl).pipe(Effect.result);
      if (Result.isFailure(opened)) {
        yield* Effect.logWarning("Opening a link in the browser failed.");
        yield* setNotice(notices.linkNotOpened);
      }
    });

  /**
   * "Open in Slack" on message `messageId` of the channel on screen: its
   * Slack address as the state holds it (`heldOpenInSlackIn`), opened only
   * when it is Slack's (`slackPermalinkOf`) and a link `safeLinkUrl`
   * allows. The window names the message, never an address.
   */
  const openInSlack = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const held = heldOpenInSlackIn(
        yield* Ref.get(state),
        { accountId, workspaceId, channelId },
        messageId,
      );
      const slackUrl = held === undefined ? undefined : slackPermalinkOf(held);
      const safeUrl = slackUrl === undefined ? undefined : safeLinkUrl(slackUrl);
      if (safeUrl === undefined) {
        yield* Effect.logWarning(
          "The window asked to open in Slack a message with no Slack address; nothing was opened.",
        );
        return;
      }
      const opened = yield* browser.open(safeUrl).pipe(Effect.result);
      if (Result.isFailure(opened)) {
        yield* Effect.logWarning("Opening a message in Slack failed.");
        yield* setNotice(notices.linkNotOpened);
      }
    });

  /**
   * "Open in Slack" on the Slack file at `position` of message `messageId`
   * of the channel on screen: its Slack address as the state holds it
   * (`heldSlackFileLinkIn`), opened only when it is Slack's
   * (`slackFileLinkOf`) and a link `safeLinkUrl` allows. The window names
   * the message and the position, never an address.
   */
  const openSlackFile = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    position: number,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const held = heldSlackFileLinkIn(
        yield* Ref.get(state),
        { accountId, workspaceId, channelId },
        messageId,
        position,
      );
      const slackUrl = held === undefined ? null : slackFileLinkOf(held);
      const safeUrl = slackUrl === null ? undefined : safeLinkUrl(slackUrl);
      if (safeUrl === undefined) {
        yield* Effect.logWarning(
          "The window asked to open in Slack a file with no Slack address; nothing was opened.",
        );
        return;
      }
      const opened = yield* browser.open(safeUrl).pipe(Effect.result);
      if (Result.isFailure(opened)) {
        yield* Effect.logWarning("Opening a file in Slack failed.");
        yield* setNotice(notices.linkNotOpened);
      }
    });

  /**
   * "Try again" on a message the person wrote that did not reach Slack
   * (`slackNotSent`): asks the server to send their writes about it again,
   * with the account's `signed-in` token. Only for a message the window
   * can be showing with that line: of the channel on screen, held with
   * `slackNotSent` or listed as not deleted in Slack (the window is not
   * trusted), and one press at a time per message (`slackRetries`), until
   * a read of it says how it went. The message's line goes once the room's
   * notice brings its change; a failure says so in the notice, with the
   * server's own sentence when it gave one (their Slack account is not
   * connected).
   */
  const retrySlackSync = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      const key = { accountId, workspaceId, channelId };
      const pressed = yield* Ref.modify(state, (current) => {
        const channel = current.channel;
        if (channel === undefined || !isOnScreen(current, key)) {
          return ["not-shown", current] as const;
        }
        const held = heldMessage(current, messageId);
        const shownNotSent = held?.slackNotSent === true;
        const listed = channel.slackNotDeleted.get(messageId);
        if (!shownNotSent && (listed === undefined || listed.done)) {
          return ["not-shown", current] as const;
        }
        if (channel.slackRetries.has(messageId)) {
          return ["out", current] as const;
        }
        const slackRetries = new Map(channel.slackRetries);
        slackRetries.set(messageId, held?.change ?? 0);
        const slackSent = new Set(channel.slackSent);
        slackSent.delete(messageId);
        return [
          "pressed",
          { ...current, channel: { ...channel, slackRetries, slackSent } },
        ] as const;
      });
      if (pressed === "not-shown") {
        yield* Effect.logWarning(
          "The window asked to send to Slack again a message it does not show so; nothing was sent.",
        );
        return;
      }
      if (pressed === "out") {
        return;
      }
      yield* setNotice(null);
      yield* settleAndPublish;
      const ended = Ref.update(state, (current) => {
        const channel = current.channel;
        if (
          channel === undefined ||
          !isOnScreen(current, key) ||
          !channel.slackRetries.has(messageId)
        ) {
          return current;
        }
        const slackRetries = new Map(channel.slackRetries);
        slackRetries.delete(messageId);
        return { ...current, channel: { ...channel, slackRetries } };
      }).pipe(Effect.andThen(settleAndPublish));
      const session = (yield* accounts.signedInSessions).find(
        (candidate) => candidate.accountId === accountId,
      );
      if (session === undefined) {
        yield* ended;
        yield* setNotice(notices.slackRetryNotSent);
        return;
      }
      const answer = yield* server
        .retrySlackSync(session.token, workspaceId, channelId, messageId)
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        // Nothing was queued (held back as another Slack account's post):
        // the stamp the server made brings the reason; nothing more to wait for.
        if (answer.success.queued === 0) {
          yield* ended;
        }
        return;
      }
      yield* ended;
      yield* Effect.logWarning(
        `Sending a message to Slack again failed: ${describeFailure(answer.failure)}`,
      );
      if (answer.failure instanceof NotSignedIn) {
        yield* checkAccountsLater;
      }
      yield* setNotice(
        answer.failure instanceof ChannelArchived
          ? archivedChannelRefusal
          : answer.failure instanceof WorkspaceActionNotAllowed
            ? (refusalSentence(answer.failure) ?? notices.slackRetryNotSent)
            : notices.slackRetryNotSent,
      );
    });

  return {
    openLink,
    openInSlack,
    openSlackFile,
    retrySlackSync,
  };
};
