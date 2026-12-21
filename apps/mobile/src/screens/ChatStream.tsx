import { memo, type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from "react-native";
import type { MentionNames, StreamRow } from "../lib/messageModel.ts";
import type { Message } from "../lib/wire.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { ChevronDown } from "../ui/icons.ts";
import { MessageRow, StreamDivider, UnsentRow } from "../ui/MessageRow.tsx";

const rowKey = (row: StreamRow) => row.key;

/**
 * A conversation's or thread's rows, newest at the bottom: an inverted
 * `FlatList`, so the list opens at the newest message, keeps its place
 * while older pages load above, and asks for them near the top.
 *
 * With `focusKey`, it scrolls once to that row as soon as it is listed
 * (a search hit's message) and tints it for a moment. Scrolled back a
 * way, a round button brings the newest message back.
 */
export const ChatStream = memo(function ChatStream({
  rows,
  header,
  loadingOlder,
  namesOf,
  unsentNames,
  connected,
  now,
  canReact,
  showLinkPreviews,
  onLoadOlder,
  onLongPress,
  onOpenThread,
  onToggleReaction,
  onRetrySlack,
  onRetryUnsent,
  onDiscardUnsent,
  focusKey = null,
  focusNonce = 0,
}: {
  readonly rows: ReadonlyArray<StreamRow>;
  /** Drawn above the oldest row: a thread's parent. */
  readonly header?: ReactElement | null;
  readonly loadingOlder: boolean;
  readonly namesOf: (message: Message) => MentionNames;
  readonly unsentNames: MentionNames;
  readonly connected: boolean;
  readonly now: number;
  readonly canReact: boolean;
  readonly showLinkPreviews: boolean;
  readonly onLoadOlder: () => void;
  readonly onLongPress: (message: Message) => void;
  readonly onOpenThread?: (message: Message) => void;
  readonly onToggleReaction: (message: Message, emoji: string) => void;
  readonly onRetrySlack: (message: Message) => void;
  readonly onRetryUnsent: (clientMessageId: string) => void;
  readonly onDiscardUnsent: (clientMessageId: string) => void;
  /** The row to scroll to and tint once it is listed, or `null`. */
  readonly focusKey?: string | null;
  /** Incremented on repeat jumps to the same `focusKey` so it scrolls again. */
  readonly focusNonce?: number;
}) {
  const { colors, spacing } = useTheme();
  const newestFirst = useMemo(() => [...rows].reverse(), [rows]);
  const list = useRef<FlatList<StreamRow>>(null);
  const focused = useRef<string | null>(null);
  const retries = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const [lit, setLit] = useState<string | null>(null);
  const [awayFromNewest, setAwayFromNewest] = useState(false);
  const shownRows = useRef(newestFirst);

  const later = useCallback((run: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      run();
    }, ms);
    timers.current.add(timer);
  }, []);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending) {
        clearTimeout(timer);
      }
      pending.clear();
    };
  }, []);

  /** Scrolls to the row `key` names now, wherever newer rows moved it. */
  const scrollTo = useCallback((key: string) => {
    const index = shownRows.current.findIndex((row) => row.key === key);
    if (index >= 0) {
      list.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true });
    }
  }, []);

  useEffect(() => {
    shownRows.current = newestFirst;
    const focusToken = focusKey === null ? null : `${focusKey}#${focusNonce}`;
    if (focusKey === null || focusToken === null || focused.current === focusToken) {
      return;
    }
    if (!newestFirst.some((row) => row.key === focusKey)) {
      return;
    }
    focused.current = focusToken;
    retries.current = 0;
    // After this render, once the rows it just got are laid out.
    later(() => {
      setLit(focusKey);
      scrollTo(focusKey);
    }, 0);
    later(() => setLit((shown) => (shown === focusKey ? null : shown)), focusTintMs);
  }, [focusKey, focusNonce, newestFirst, later, scrollTo]);

  const handleScrollToIndexFailed = useCallback(
    ({
      index,
      averageItemLength,
    }: {
      readonly index: number;
      readonly averageItemLength: number;
    }) => {
      // Rows far from the screen are not measured yet: jump near the row, then try again.
      list.current?.scrollToOffset({ offset: averageItemLength * index, animated: false });
      if (retries.current >= maxFocusRetries) {
        return;
      }
      retries.current += 1;
      later(() => {
        if (focusKey !== null && focused.current === `${focusKey}#${focusNonce}`) {
          scrollTo(focusKey);
        }
      }, 120);
    },
    [focusKey, focusNonce, later, scrollTo],
  );

  // Inverted: an offset of 0 is the newest message.
  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const away = event.nativeEvent.contentOffset.y > jumpAfterOffset;
    setAwayFromNewest((shown) => (shown === away ? shown : away));
  }, []);

  const jumpToNewest = useCallback(() => {
    list.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);

  const contentContainerStyle = useMemo(() => ({ paddingVertical: spacing.sm }), [spacing.sm]);

  const listFooter = useMemo(
    () => (
      <View>
        {header ?? null}
        {loadingOlder ? (
          <ActivityIndicator
            accessibilityLabel="Loading earlier messages"
            color={colors.secondary}
            style={{ margin: spacing.md }}
          />
        ) : null}
      </View>
    ),
    [header, loadingOlder, colors.secondary, spacing.md],
  );

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<StreamRow>) => {
      switch (item.kind) {
        case "day":
          return <StreamDivider label={item.label} unread={false} />;
        case "unread":
          return <StreamDivider label="New" unread />;
        case "unsent":
          return (
            <UnsentRow
              entry={item.entry}
              names={unsentNames}
              connected={connected}
              onRetry={onRetryUnsent}
              onDiscard={onDiscardUnsent}
            />
          );
        default: {
          const row = (
            <MessageRow
              message={item.message}
              grouped={item.grouped}
              names={namesOf(item.message)}
              now={now}
              canReact={canReact}
              showLinkPreviews={showLinkPreviews}
              onLongPress={onLongPress}
              {...(onOpenThread === undefined ? {} : { onOpenThread })}
              onToggleReaction={onToggleReaction}
              onRetrySlack={onRetrySlack}
            />
          );
          return item.key === lit ? (
            <View style={{ backgroundColor: colors.highlight }}>{row}</View>
          ) : (
            row
          );
        }
      }
    },
    [
      unsentNames,
      connected,
      onRetryUnsent,
      onDiscardUnsent,
      namesOf,
      now,
      canReact,
      showLinkPreviews,
      onLongPress,
      onOpenThread,
      onToggleReaction,
      onRetrySlack,
      lit,
      colors.highlight,
    ],
  );

  return (
    <View style={styles.fill}>
      <FlatList
        ref={list}
        inverted
        data={newestFirst}
        extraData={`${lit ?? ""}:${showLinkPreviews ? "1" : "0"}`}
        keyExtractor={rowKey}
        onScrollToIndexFailed={handleScrollToIndexFailed}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        onEndReached={onLoadOlder}
        onEndReachedThreshold={0.4}
        contentContainerStyle={contentContainerStyle}
        ListFooterComponent={listFooter}
        renderItem={renderItem}
        onScroll={handleScroll}
        scrollEventThrottle={100}
        style={styles.fill}
      />
      {awayFromNewest ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Jump to newest messages"
          onPress={jumpToNewest}
          hitSlop={6}
          style={({ pressed }) => [
            styles.jump,
            {
              right: spacing.gutter,
              backgroundColor: pressed ? colors.hover : colors.dockSurface,
              borderColor: colors.border,
            },
          ]}
        >
          <ChevronDown size={20} color={colors.onSurface} strokeWidth={iconStroke.strong} />
        </Pressable>
      ) : null}
    </View>
  );
});

/** How far back the list must be scrolled before the jump button shows. */
const jumpAfterOffset = 260;

/** How long a row a screen opened at stays tinted. */
const focusTintMs = 2500;

/** How many times a scroll to a row not measured yet tries again. */
const maxFocusRetries = 4;

const styles = StyleSheet.create({
  fill: { flex: 1 },
  jump: {
    position: "absolute",
    bottom: 14,
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000000",
    shadowOpacity: 0.08,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
    elevation: 4,
  },
});
