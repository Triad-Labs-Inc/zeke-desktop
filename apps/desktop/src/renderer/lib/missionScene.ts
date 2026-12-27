import type { StudioProvider, StudioRun, UnreadViewEncoded } from "@zeke/shared";
import { unreadCountLabel } from "@zeke/shared/unreadCounts";
import { needsStudioApproval } from "@zeke/shared/studioThreadProgress";
import type { StudioChatSummary } from "../../studioIpc.ts";
import { studioProviderLabels } from "./studioModels.ts";
import { studioNeedsIn, type StudioThreadForest, isStudioRunAtWork } from "./studioThreadTree.ts";
import { studioNeedsYouWords } from "./studioProjects.ts";
import type { WorkspaceThreads } from "./useFollowedThreads.ts";
import type { WorkspaceInbox } from "./useInbox.ts";
import { isMutedIn, unreadWorkspaceIn } from "./useUnread.ts";

/**
 * What the window shows in Mission Control, which answers one question:
 * does Zeke need the person? Only from what the window already knows of
 * the workspace on screen, and only in words that are true: while a part
 * of it has not loaded, nothing says that all is quiet.
 */

/** From this many replies on, a followed thread with news counts as one that got long. */
export const longThreadReplies = 100;

export type MissionSceneKind = "waiting" | "mention" | "replies" | "working" | "quiet";

export interface MissionScene {
  readonly kind: MissionSceneKind;
  /** One line or two, set very large. */
  readonly headline: ReadonlyArray<string>;
  readonly detail: string | null;
  /** The agents it is about, each once, for their icons. */
  readonly providers: ReadonlyArray<StudioProvider>;
}

export interface MissionSceneFacts {
  /** The workspace on screen. */
  readonly accountId: string;
  readonly workspaceId: string;
  readonly unread: UnreadViewEncoded | undefined;
  /** The threads followed in this workspace, once known. */
  readonly threads: WorkspaceThreads | undefined;
  /** The person's Inbox in this workspace, once known. */
  readonly inbox: WorkspaceInbox | undefined;
  /** This workspace's Studio threads, once known. */
  readonly studio: StudioThreadForest | undefined;
  /** Studio's runs that have not ended. */
  readonly runs: ReadonlyArray<StudioRun>;
}

/** The agents of these threads: the one at a run now, else the one its last message was for. */
const providersOf = (
  chats: ReadonlyArray<StudioChatSummary>,
  runs: ReadonlyArray<StudioRun>,
): ReadonlyArray<StudioProvider> => [
  ...new Set(
    chats.flatMap(({ chat }) => {
      const run = runs.find(({ chatId }) => chatId === chat.chatId);
      return (run?.target ?? chat.lastTarget)?.provider ?? [];
    }),
  ),
];

const waitingScene = (
  chats: ReadonlyArray<StudioChatSummary>,
  runs: ReadonlyArray<StudioRun>,
  what: string,
): MissionScene | null => {
  if (chats.length === 0) return null;
  const providers = providersOf(chats, runs);
  const [provider] = providers;
  const one = provider === undefined ? "An agent" : studioProviderLabels[provider];
  const who = chats.length === 1 ? `${one} needs` : `${chats.length} agents need`;
  return {
    kind: "waiting",
    headline: [who, what],
    detail: "Honk has the ring",
    providers,
  };
};

const counted = (count: number, one: string, many: string) =>
  `${unreadCountLabel(count)} ${count === 1 ? one : many}`;

/** The scene for these facts; `null` while too little is known to say anything true. */
export const missionSceneOf = ({
  accountId,
  workspaceId,
  unread,
  threads,
  inbox,
  studio,
  runs,
}: MissionSceneFacts): MissionScene | null => {
  const chats = studio === undefined ? [] : [...studio.byId.values()].map((node) => node.summary);

  const waiting =
    waitingScene(
      chats.filter(({ activeRunStatus, pendingApprovalCount }) =>
        needsStudioApproval(
          activeRunStatus === null ? [] : [activeRunStatus],
          pendingApprovalCount > 0,
        ),
      ),
      runs,
      "a yes.",
    ) ??
    waitingScene(
      chats.filter(({ mail }) => (mail?.questionsForPerson ?? 0) > 0),
      runs,
      "an answer.",
    );
  if (waiting !== null) return waiting;

  const here = { accountId, workspaceId };
  const channels = unreadWorkspaceIn(unread, here)?.channels;
  const isMuted = (channelId: string) => isMutedIn(unread, here, channelId);
  const mentions = channels?.reduce((sum, { mentionCount }) => sum + mentionCount, 0) ?? 0;
  if (mentions > 0) {
    return {
      kind: "mention",
      headline: ["Zeke heard", "your name."],
      detail: counted(mentions, "mention", "mentions"),
      providers: [],
    };
  }

  const replies = Math.max(
    0,
    ...(threads?.items ?? [])
      .filter(({ hasNew, channelId }) => hasNew && !isMuted(channelId))
      .map(({ replyCount }) => replyCount),
  );
  if (replies >= longThreadReplies) {
    return {
      kind: "replies",
      headline: [`${replies.toLocaleString("en-US")} replies.`, "Honk is in there."],
      detail: null,
      providers: [],
    };
  }

  const working = chats.filter(({ activeRunStatus }) => isStudioRunAtWork(activeRunStatus));
  if (working.length > 0) {
    return {
      kind: "working",
      headline: ["Agents at work."],
      detail: "Byte says just one more bug",
      providers: providersOf(working, runs),
    };
  }

  if (
    channels === undefined ||
    threads?.status !== "loaded" ||
    inbox?.status !== "loaded" ||
    studio === undefined
  ) {
    return null;
  }
  const messages = channels
    .filter(({ channelId }) => !isMuted(channelId))
    .reduce((sum, { unreadCount }) => sum + unreadCount, 0);
  const left =
    studioNeedsYouWords(studioNeedsIn(studio.mains)) ??
    (messages > 0
      ? counted(messages, "unread message", "unread messages")
      : inbox.unreadCount > 0
        ? `${unreadCountLabel(inbox.unreadCount)} new in your Inbox`
        : threads.hasUnread
          ? "New replies in your threads"
          : null);
  return {
    kind: "quiet",
    headline: [left === null ? "All quiet." : "Nearly quiet."],
    detail: left ?? "Nothing needs you.",
    providers: [],
  };
};
