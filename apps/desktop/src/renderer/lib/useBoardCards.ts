import type { BoardCardHost } from "@zeke/board-editor";
import { type BoardCardNames, BoardCards, type DrawSlide } from "@zeke/board-editor/cardContents";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { SearchResultTarget } from "../../searchIpc.ts";
import { type RecentMessage, searchBoardCards } from "./boardCardSearch.ts";
import { isConversation, placeName } from "./conversations.ts";
import { rememberDocumentPlace } from "./documentPlace.ts";
import { latestValue } from "./latestValue.ts";
import { readQuickSwitcherRecents } from "./quickSwitcherRecents.ts";
import { relativeTime } from "./relativeTime.ts";
import type { ChannelEntry } from "./useChannels.ts";
import type { DocsController } from "./useDocs.ts";

/** What the rest of the window lends a whiteboard for its cards. */
export interface BoardCardSources {
  readonly channels: ReadonlyArray<ChannelEntry>;
  readonly people: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
  /** Messages of the channel shown last, newest first. */
  readonly recentMessages: ReadonlyArray<RecentMessage>;
  /** Shows a message where it was written. */
  readonly openMessage: (target: SearchResultTarget, isConversation: boolean) => void;
}

/** The names of the workspace's people and conversations, as this window has them. */
const namesOf = (
  viewerId: string,
  { channels, people }: Pick<BoardCardSources, "channels" | "people">,
): BoardCardNames => {
  const names = new Map(people.map(({ userId, name }) => [userId, name]));
  const conversations = new Map<string, string>();
  for (const channel of channels) {
    if (!isConversation(channel)) continue;
    conversations.set(channel.id, placeName(channel, viewerId));
    for (const { userId, name } of channel.conversation.people) {
      if (!names.has(userId)) names.set(userId, name);
    }
  }
  return {
    personOf: (userId) => names.get(userId),
    conversationOf: (channelId) => conversations.get(channelId),
  };
};

export interface OpenBoardCards {
  readonly cards: BoardCards;
  readonly host: BoardCardHost;
  /** For words of a card this window has no answer for yet. */
  readonly names: BoardCardNames;
  readonly drawSlide: DrawSlide;
}

interface Latest {
  readonly docs: DocsController;
  readonly sources: BoardCardSources;
  readonly names: BoardCardNames;
}

/**
 * The cards of one open whiteboard (`boardCards.ts`), for as long as its
 * page shows, and what the canvas asks of the window for them; `null` until
 * the page has mounted.
 */
export function useBoardCards({
  accountId,
  workspaceId,
  docs,
  sources,
}: {
  accountId: string;
  workspaceId: string;
  docs: DocsController;
  sources: BoardCardSources;
}): OpenBoardCards | null {
  // Loaded with the first slide: it brings the slides' drawing and font.
  const drawSlide = useCallback<DrawSlide>(
    async (docId, part) => {
      const { drawBoardSlide } = await import("./boardSlides.ts");
      return drawBoardSlide(window.zeke, { accountId, workspaceId, docId }, part);
    },
    [accountId, workspaceId],
  );
  const [cards, setCards] = useState<BoardCards | null>(null);
  useLayoutEffect(() => {
    const made = new BoardCards({
      zeke: window.zeke,
      accountId,
      workspaceId,
      drawSlide,
      viewId: crypto.randomUUID(),
      ago: relativeTime,
    });
    // oxlint-disable-next-line react/set-state-in-effect -- it holds timers and content: made here, closed by this effect's cleanup
    setCards(made);
    return () => {
      made.close();
      setCards(null);
    };
  }, [accountId, workspaceId, drawSlide]);

  const { channels, people } = sources;
  const names = useMemo(
    () => namesOf(accountId, { channels, people }),
    [accountId, channels, people],
  );
  useEffect(() => cards?.setNames(names), [cards, names]);

  const { workspace } = docs;
  const listed = workspace?.status === "loaded" && !workspace.fromCache ? workspace.docs : null;
  useEffect(() => {
    if (listed !== null) {
      cards?.docsChanged(new Map(listed.map((doc) => [doc.id, doc])));
    }
  }, [cards, listed]);

  useEffect(() => {
    if (cards === null) return undefined;
    const onVisible = () => cards.setVisible(document.visibilityState === "visible");
    const onFocus = () => cards.refresh();
    onVisible();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    const stopHearing = window.zeke.onBoardCardsChanged((event) => {
      if (event.accountId === accountId && event.workspaceId === workspaceId) {
        cards.messagesChanged(event);
      }
    });
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
      stopHearing();
    };
  }, [cards, accountId, workspaceId]);

  // The host stays the same, so the canvas does not start over as the lists change.
  const latest = useMemo(() => latestValue<Latest | null>(null), []);
  useLayoutEffect(() => latest.set({ docs, sources, names }));
  const host = useMemo((): BoardCardHost | null => {
    if (cards === null) return null;
    return {
      get: cards.get,
      show: cards.show,
      subscribe: cards.subscribe,
      choices: cards.choices,
      open: (target) => {
        const now = latest.get();
        if (now === null) return;
        if (target.kind !== "message") {
          rememberDocumentPlace(target);
          now.docs.openFromBoard(target.docId);
          return;
        }
        const { channelId, messageId } = target;
        const channel = now.sources.channels.find(({ id }) => id === channelId);
        now.sources.openMessage(
          { channelId, messageId, parentMessageId: cards.parentMessageOf(target) },
          channel !== undefined && isConversation(channel),
        );
      },
      readLink: async (link): Promise<WhiteboardCardTarget | null> => {
        const named = await window.zeke.readBoardLink(workspaceId, link);
        if (named === null || named.kind === "message") return named;
        // Only a doc in the person's own list has a kind to make a card of.
        const { docId } = named;
        const doc = latest.get()?.docs.workspace?.docs.find(({ id }) => id === docId);
        const kind = doc === undefined ? "whiteboard" : (doc.kind ?? "doc");
        return kind === "whiteboard" ? null : { kind, docId };
      },
      search: (query, onFound) => {
        const now = latest.get();
        if (now === null) return () => undefined;
        return searchBoardCards(
          (options) => window.zeke.searchWorkspace(accountId, workspaceId, options),
          {
            docs: now.docs.workspace?.docs ?? [],
            recentDocIds: readQuickSwitcherRecents(accountId, workspaceId).docIds,
            recentMessages: now.sources.recentMessages,
            viewerId: accountId,
            personOf: now.names.personOf,
          },
          query,
          onFound,
        );
      },
    };
  }, [cards, latest, accountId, workspaceId]);
  return useMemo(
    () => (cards === null || host === null ? null : { cards, host, names, drawSlide }),
    [cards, host, names, drawSlide],
  );
}
