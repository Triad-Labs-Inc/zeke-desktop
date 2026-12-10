import type { ApiClient } from "../lib/apiClient.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import type { AppActivity, LiveStatus, SetTimer } from "../lib/liveRoom.ts";
import { coalesced } from "./coalesced.ts";
import { type AccountBinding, sameAccountBinding } from "./notificationSettingsController.ts";

/**
 * The app icon's badge while the app is open: the server's count for the
 * signed-in person (`GET /api/push/badge`), the number every push carries as
 * `aps.badge` and the desktop Dock shows, never the Inbox tab's count. It
 * is read again, after {@link badgeSettleMs} so a burst reads once, when:
 *
 * - the account changes (signing out clears the badge; the session
 *   stopping leaves it as it is);
 * - the app comes back to the front, since pushes and reads elsewhere
 *   changed it meanwhile;
 * - the open workspace's room connects, or tells of something that moves
 *   unread state (`changesBadge`);
 * - a push arrives while the app is open (`pushArrived`), which covers the
 *   person's other workspaces, whose rooms this phone does not hear.
 *
 * An answer for an account no longer signed in is dropped. Reads on
 * another device, in a workspace whose room this phone does not hear, show
 * once the app comes back or the next push arrives.
 */

/** How long a refresh waits for the notices that come with it. */
export const badgeSettleMs = 400;

export interface BadgeServices {
  readonly api: ApiClient;
  readonly setTimer: SetTimer;
  readonly appActivity: AppActivity;
  /** Shows `count` on the icon (`PushController.syncBadge`). */
  readonly setBadge: (count: number) => void;
  readonly onSessionEnded: (accountId: string) => void;
  /** Whether `channelId` is a channel (not a conversation) of the open workspace. */
  readonly isChannel: (channelId: string) => boolean;
}

/** Whether a notice of the open workspace can change the badge. */
const changesBadge = (
  notice: LiveNotice,
  viewerId: string,
  isChannel: (channelId: string) => boolean,
) => {
  switch (notice["_tag"]) {
    case "ChannelMessage": {
      if (notice.authorUserId === viewerId) {
        return false;
      }
      // A channel counts only mentions; a conversation, or a channel this
      // phone does not list, every message. A server that sends no
      // mentions is read again.
      const mentions = notice.mentions;
      return (
        !isChannel(notice.channelId) ||
        mentions === undefined ||
        mentions.channel ||
        mentions.here ||
        mentions.userIds.includes(viewerId)
      );
    }
    case "MessagesChanged":
      return notice.reactionOnly !== true;
    case "ChannelRead":
    case "ChannelUnread":
    case "ChannelNotifyChanged":
    case "ChannelsChanged":
    case "InboxChanged":
    case "MembersChanged":
      return true;
    default:
      return false;
  }
};

export const createBadgeController = (services: BadgeServices) => {
  const { api } = services;
  let account: AccountBinding | null = null;
  /** Grows with every account change: an older answer is dropped. */
  let generation = 0;
  let cancelWait: (() => void) | null = null;
  let stopActivity: (() => void) | null = null;
  /** After `stop`, nothing reads or sets the badge again. */
  let stopped = false;

  const load = coalesced(async () => {
    const started = generation;
    const active = account;
    if (active === null) {
      return;
    }
    const answer = await api.getAppBadge(active.token);
    if (started !== generation || stopped) {
      return;
    }
    if (answer.ok) {
      services.setBadge(answer.value.count);
    } else if (answer.error.kind === "unauthorized") {
      services.onSessionEnded(active.accountId);
    }
  });

  /** Reads the badge again once the burst it belongs to has settled. */
  const refresh = () => {
    if (account === null || stopped || cancelWait !== null) {
      return;
    }
    cancelWait = services.setTimer(() => {
      cancelWait = null;
      void load();
    }, badgeSettleMs);
  };

  return {
    start: () => {
      stopped = false;
      if (stopActivity !== null) {
        return;
      }
      stopActivity = services.appActivity.subscribe((state) => {
        if (state === "active") {
          refresh();
        }
      });
    },

    /** The session is going away: the icon keeps its number, as when the app is closed. */
    stop: () => {
      stopped = true;
      generation += 1;
      stopActivity?.();
      stopActivity = null;
      cancelWait?.();
      cancelWait = null;
    },

    /** Binds the badge to the signed-in account, or to none, which clears it. */
    bindAccount: (next: AccountBinding | null) => {
      if (stopped || sameAccountBinding(account, next)) {
        return;
      }
      generation += 1;
      account = next;
      cancelWait?.();
      cancelWait = null;
      if (next === null) {
        services.setBadge(0);
        return;
      }
      void load();
    },

    /** A notice of the open workspace's room. */
    heard: (notice: LiveNotice) => {
      if (account !== null && changesBadge(notice, account.accountId, services.isChannel)) {
        refresh();
      }
    },

    /** The open workspace's room connected: what it missed may have moved the badge. */
    liveStatus: (status: LiveStatus) => {
      if (status === "connected") {
        refresh();
      }
    },

    /** A push arrived while the app is open. */
    pushArrived: refresh,
  };
};

export type BadgeController = ReturnType<typeof createBadgeController>;
