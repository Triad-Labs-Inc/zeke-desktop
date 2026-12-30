import type { AccountsViewEncoded, DocKind, WorkspacesViewEncoded } from "@zeke/shared";
import type {
  AnalyticsConversationKind,
  AnalyticsEventMap,
  AnalyticsEventName,
} from "@zeke/shared/analyticsEvents";
import { useEffect, useRef } from "react";
import { analyticsCapture, analyticsIdentify, analyticsScreen } from "./analyticsClient.ts";
import type { Place } from "./navigationHistory.ts";
import type { WorkspacePage } from "./workspacePage.ts";

/**
 * The screen on show as a route template: never a channel's, a doc's or
 * a person's id or name, only which kind of screen it is.
 */
export const screenPathFor = (screen: {
  /** The Settings section on show (`SettingsSection`), or `undefined` while Settings is closed. */
  readonly settingsSection: string | undefined;
  /** The Help view on show (`HelpViewId`), or `undefined` while Help is closed. */
  readonly helpTopic?: string | undefined;
  readonly onboarding: boolean;
  readonly page: WorkspacePage;
  readonly place: Place;
}): string => {
  if (screen.settingsSection !== undefined) {
    return `/settings/${screen.settingsSection}`;
  }
  if (screen.helpTopic !== undefined) {
    return screen.helpTopic === "overview" ? "/help" : `/help/${screen.helpTopic}`;
  }
  if (screen.onboarding) {
    return "/onboarding";
  }
  if (screen.page === "channel") {
    return screen.place === "dms" ? "/dm" : "/channel";
  }
  if (screen.page === "pick-conversation") {
    return "/dms";
  }
  return `/${screen.page}`;
};

/** What session events are worked out from: ids and counts, never a name or an email. */
export interface AnalyticsSessionFacts {
  /** Both the accounts and the workspaces have loaded: before, nothing is an event. */
  readonly ready: boolean;
  readonly accountId: string | null;
  readonly workspaceId: string | null;
  /** The accounts still usable (not signed out) on this computer. */
  readonly accountIds: ReadonlyArray<string>;
  /** A sign-in through the browser is under way. */
  readonly signingIn: boolean;
  readonly workspaceCount: number;
}

export const analyticsSessionFactsOf = (
  accounts: AccountsViewEncoded | undefined,
  workspaces: WorkspacesViewEncoded | undefined,
  accountId: string | null,
  workspaceId: string | null,
): AnalyticsSessionFacts => ({
  ready: accounts !== undefined && workspaces !== undefined,
  accountId,
  workspaceId,
  // As `useAccounts.ts`'s `usableAccounts`, which this pure module cannot import (it reads `window`).
  accountIds: (accounts?.accounts ?? [])
    .filter((account) => account.status !== "signed-out")
    .map((account) => account.id),
  signingIn: accounts !== undefined && accounts.signIn !== "idle",
  workspaceCount:
    workspaces?.accounts.find((entry) => entry.accountId === accountId)?.workspaces.length ?? 0,
});

interface SessionEvent<Name extends AnalyticsEventName> {
  readonly name: Name;
  readonly properties: AnalyticsEventMap[Name];
}

type AnySessionEvent =
  | SessionEvent<"user_signed_out">
  | SessionEvent<"user_signed_in">
  | SessionEvent<"account_switched">
  | SessionEvent<"workspace_switched">;

/** What session events remember from one moment of the window to the next. */
export interface AnalyticsSessionMemory {
  /** The workspace the account was last in, so a pass through no workspace still counts as a switch. */
  readonly lastWorkspaceId: string | null;
  /**
   * Accounts that appeared on this computer since the last account change:
   * signed in just now. The accounts list may name one a moment before it
   * becomes the active account.
   */
  readonly freshAccountIds: ReadonlyArray<string>;
}

export const noAnalyticsSessionMemory: AnalyticsSessionMemory = {
  lastWorkspaceId: null,
  freshAccountIds: [],
};

/**
 * The sign-ins, sign-outs and switches between two moments of the window,
 * the same events the phone records (`apps/mobile/src/lib/analytics.ts`):
 * `before` goes out under the person who was signed in, `after` under the
 * one who is now.
 */
export const sessionEventsBetween = (
  previous: AnalyticsSessionFacts | undefined,
  next: AnalyticsSessionFacts,
  memory: AnalyticsSessionMemory,
): {
  readonly before: ReadonlyArray<AnySessionEvent>;
  readonly after: ReadonlyArray<AnySessionEvent>;
  readonly memory: AnalyticsSessionMemory;
} => {
  const before: Array<AnySessionEvent> = [];
  const after: Array<AnySessionEvent> = [];
  if (previous === undefined || !previous.ready || !next.ready) {
    return {
      before,
      after,
      memory: { ...memory, lastWorkspaceId: next.workspaceId ?? memory.lastWorkspaceId },
    };
  }
  let fresh = [
    ...memory.freshAccountIds,
    ...next.accountIds.filter((id) => !previous.accountIds.includes(id)),
  ].filter((id, index, all) => next.accountIds.includes(id) && all.indexOf(id) === index);
  const accountChanged = previous.accountId !== next.accountId;
  // The last account is gone from this computer: signed out, by the person or the server.
  const previousLeft = previous.accountId !== null && !next.accountIds.includes(previous.accountId);
  if (accountChanged && previousLeft) {
    before.push({ name: "user_signed_out", properties: {} });
  }
  if (accountChanged && next.accountId !== null) {
    if (previous.signingIn || fresh.includes(next.accountId)) {
      after.push({ name: "user_signed_in", properties: { method: "google" } });
    } else if (previous.accountId !== null && !previousLeft) {
      after.push({
        name: "account_switched",
        properties: { account_count: next.accountIds.length },
      });
    }
  }
  if (accountChanged) {
    fresh = [];
  }
  let last = accountChanged ? null : memory.lastWorkspaceId;
  if (next.workspaceId !== null) {
    if (last !== null && last !== next.workspaceId) {
      after.push({
        name: "workspace_switched",
        properties: { workspace_count: next.workspaceCount },
      });
    }
    last = next.workspaceId;
  }
  return { before, after, memory: { lastWorkspaceId: last, freshAccountIds: fresh } };
};

const captureSessionEvent = <Name extends AnalyticsEventName>(event: SessionEvent<Name>) =>
  analyticsCapture(event.name, event.properties);

/**
 * Tells product analytics who is signed in (the opaque account id, and
 * the workspace's as its group), which screen is on show, and when the
 * person signs in or out or switches account or workspace. Nothing goes
 * anywhere unless the build has telemetry and the person allows it
 * (`analyticsClient.ts`).
 */
export function useAnalyticsReports({
  accounts,
  workspaces,
  accountId,
  workspaceId,
  workspaceRole,
  screen,
}: {
  readonly accounts: AccountsViewEncoded | undefined;
  readonly workspaces: WorkspacesViewEncoded | undefined;
  readonly accountId: string | null;
  readonly workspaceId: string | null;
  readonly workspaceRole: string | undefined;
  readonly screen: string;
}) {
  const seen = useRef<{
    facts: AnalyticsSessionFacts | undefined;
    memory: AnalyticsSessionMemory;
  }>({ facts: undefined, memory: noAnalyticsSessionMemory });
  useEffect(() => {
    const facts = analyticsSessionFactsOf(accounts, workspaces, accountId, workspaceId);
    const events = sessionEventsBetween(seen.current.facts, facts, seen.current.memory);
    seen.current = { facts, memory: events.memory };
    events.before.forEach(captureSessionEvent);
    analyticsIdentify(
      accountId === null
        ? null
        : {
            userId: accountId,
            workspaceId,
            ...(workspaceRole === undefined ? {} : { workspaceRole }),
          },
    );
    events.after.forEach(captureSessionEvent);
  }, [accounts, workspaces, accountId, workspaceId, workspaceRole]);
  useEffect(() => {
    analyticsScreen(screen);
  }, [screen]);
}

/** A conversation's kind as analytics names it; notes to self count as a DM. */
export const conversationKindOfChannel = (channel: {
  readonly conversation: {
    readonly people: ReadonlyArray<unknown>;
    readonly slackPeople?: ReadonlyArray<unknown>;
  } | null;
}): AnalyticsConversationKind => {
  if (channel.conversation === null) {
    return "channel";
  }
  const count =
    channel.conversation.people.length + (channel.conversation.slackPeople?.length ?? 0);
  return count > 2 ? "group-dm" : "dm";
};

/** A message the main process took to send: `message_sent`, and `thread_replied` for a reply. */
export const reportMessageSent = (
  channel: Parameters<typeof conversationKindOfChannel>[0],
  sent: { readonly inThread: boolean; readonly fileCount: number },
) => {
  const conversationKind = conversationKindOfChannel(channel);
  analyticsCapture("message_sent", {
    conversation_kind: conversationKind,
    file_count: sent.fileCount,
    in_thread: sent.inThread,
  });
  if (sent.inThread) {
    analyticsCapture("thread_replied", { conversation_kind: conversationKind });
  }
};

/** `doc_opened` once per doc shown, as soon as its kind is known. */
export function useDocOpenedReport(docId: string | null, kind: DocKind | undefined) {
  useEffect(() => {
    if (docId !== null && kind !== undefined) {
      analyticsCapture("doc_opened", { doc_kind: kind });
    }
  }, [docId, kind]);
}
