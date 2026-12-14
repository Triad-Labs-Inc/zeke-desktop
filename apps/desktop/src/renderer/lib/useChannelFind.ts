import type { MessageViewEncoded } from "@zeke/shared";
import { type RefObject, useMemo, useRef, useState } from "react";
import { useShortcut } from "../components/ui/shortcuts.tsx";
import {
  activeMatchIndex,
  type FindScope,
  findMatches,
  matchCounter,
  stepMatch,
  workspaceSearchOf,
} from "./inChannelFind.ts";
import { plainExcerptWithNames } from "./mentions.ts";
import { modalDialogIsOpen } from "./modalDialog.ts";
import { canSearchWorkspace } from "./quickSwitcher.ts";
import { recordRecentSearch } from "./quickSwitcherRecents.ts";
import type { FindHighlight } from "./useFindHighlights.ts";
import { type MembersController, membersOf } from "./useMembers.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/** Find's key: ⌘F on macOS, Ctrl+F elsewhere. */
const findKeys = "mod+f";

interface FindState {
  /** The channel it was opened in (`channelKey`), or `null` while closed. */
  readonly key: string | null;
  readonly query: string;
  /** The match stepped to, by its message; `null` is the newest. */
  readonly activeId: string | null;
  /** Counts what brings the active match into view: a new query, a step. */
  readonly scrollRequest: number;
}

const closed: FindState = { key: null, query: "", activeId: null, scrollRequest: 0 };

/** The channel on screen, as find needs it. */
export interface FindChannel {
  /** Its `channelKey`: find belongs to the channel it opened in. */
  readonly key: string;
  readonly scope: FindScope;
}

export interface ChannelFind {
  readonly open: boolean;
  readonly query: string;
  readonly counter: string;
  readonly count: number;
  /** The box: a second ⌘F selects its text again. */
  readonly input: RefObject<HTMLInputElement | null>;
  readonly scope: FindScope;
  readonly setQuery: (query: string) => void;
  /** Steps to the match above (older), round to the newest from the oldest. */
  readonly older: () => void;
  /** Steps to the match below (newer), round to the oldest from the newest. */
  readonly newer: () => void;
  readonly close: () => void;
  readonly searchWorkspace: () => void;
  /** What the list marks, while find is open. */
  readonly highlight: FindHighlight | undefined;
}

const noScope: FindScope = { name: "", isConversation: false };

/**
 * Find in the channel on screen: ⌘F (Ctrl+F) opens it while `enabled`
 * (the channel's own page, not under Settings, no dialog open), or
 * selects its box again. It belongs to the channel it opened in: another
 * channel, or leaving the channel's own page, closes it, so coming back
 * finds it closed and the text box keeps the focus.
 *
 * It looks through the loaded messages (`findMatches`), names for mention
 * tokens from the workspace's members, starting at the newest match,
 * where the person reads. The match stepped to is held by its message, so
 * an older page loading, an edit or a delete never moves it, and the list
 * scrolls to it only for a new query or a step (`scrollRequest`), never
 * because the messages changed. "Search the workspace" hands the query,
 * in this channel, to the search results (`onSearchWorkspace`).
 */
export function useChannelFind({
  channel,
  enabled,
  messages,
  entry,
  members,
  onSearchWorkspace,
}: {
  channel: FindChannel | null;
  enabled: boolean;
  messages: ReadonlyArray<MessageViewEncoded>;
  entry: AccountWorkspace;
  members: MembersController;
  onSearchWorkspace: (query: string) => void;
}): ChannelFind {
  const [state, setState] = useState<FindState>(closed);
  // Where the focus was before find opened, for Close to give it back.
  const returnFocus = useRef<HTMLElement | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const channelKey = channel?.key ?? null;
  // Another channel, or the page no longer the channel's own: find closes,
  // React's way to reset state while rendering.
  if (state.key !== null && (!enabled || state.key !== channelKey)) {
    setState(closed);
  }
  const isOpen = enabled && state.key !== null && state.key === channelKey;
  const workspaceMembers = membersOf(members, entry)?.members;
  const peopleNames = useMemo(
    () => new Map((workspaceMembers ?? []).map((member) => [member.userId, member.name])),
    [workspaceMembers],
  );
  const findable = useMemo(
    () =>
      isOpen
        ? messages.map((message) => ({
            id: message.id,
            text: plainExcerptWithNames(message.text, peopleNames),
            deleted: message.deleted,
            isHistoryLine: message.event !== null || message.docShared !== undefined,
          }))
        : [],
    [isOpen, messages, peopleNames],
  );
  const query = isOpen ? state.query : "";
  const matchIds = useMemo(() => findMatches(findable, query), [findable, query]);
  const count = matchIds.length;
  const index = activeMatchIndex(matchIds, state.activeId);
  const activeId = matchIds[index] ?? null;

  useShortcut(
    findKeys,
    () => {
      if (isOpen) {
        input.current?.focus();
        input.current?.select();
        return;
      }
      if (channelKey === null) {
        return;
      }
      returnFocus.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setState({ ...closed, key: channelKey });
    },
    { when: () => enabled && channelKey !== null && !modalDialogIsOpen() },
  );

  const step = (direction: 1 | -1) =>
    setState((previous) => ({
      ...previous,
      activeId: matchIds[stepMatch(index, count, direction)] ?? null,
      scrollRequest: previous.scrollRequest + 1,
    }));
  const close = () => {
    setState(closed);
    const element = returnFocus.current;
    returnFocus.current = null;
    if (element?.isConnected === true) {
      element.focus();
    }
  };
  const scope = channel?.scope ?? noScope;

  return {
    open: isOpen,
    query,
    counter: matchCounter(query, index, count),
    count,
    input,
    scope,
    setQuery: (next) =>
      setState((previous) => ({
        ...previous,
        query: next,
        activeId: null,
        scrollRequest: previous.scrollRequest + 1,
      })),
    older: () => step(-1),
    newer: () => step(1),
    close,
    searchWorkspace: () => {
      const handed = workspaceSearchOf(scope, query);
      if (canSearchWorkspace(handed)) {
        recordRecentSearch(entry.accountId, entry.workspace.id, handed);
      }
      setState(closed);
      returnFocus.current = null;
      onSearchWorkspace(handed);
    },
    highlight: isOpen ? { matchIds, activeId, scrollRequest: state.scrollRequest } : undefined,
  };
}
