import { type ReactElement, useMemo } from "react";
import { ActivityIndicator, FlatList, StyleSheet, View } from "react-native";
import type { MentionNames, StreamRow } from "../lib/messageModel.ts";
import type { Message } from "../lib/wire.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { MessageRow, StreamDivider, UnsentRow } from "../ui/MessageRow.tsx";

/**
 * A conversation's or thread's rows, newest at the bottom: an inverted
 * `FlatList`, so the list opens at the newest message, keeps its place
 * while older pages load above, and asks for them near the top.
 */
export function ChatStream({
  rows,
  header,
  loadingOlder,
  namesOf,
  unsentNames,
  connected,
  now,
  canReact,
  onLoadOlder,
  onLongPress,
  onOpenThread,
  onToggleReaction,
  onRetrySlack,
  onRetryUnsent,
  onDiscardUnsent,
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
  readonly onLoadOlder: () => void;
  readonly onLongPress: (message: Message) => void;
  readonly onOpenThread?: (message: Message) => void;
  readonly onToggleReaction: (message: Message, emoji: string) => void;
  readonly onRetrySlack: (message: Message) => void;
  readonly onRetryUnsent: (clientMessageId: string) => void;
  readonly onDiscardUnsent: (clientMessageId: string) => void;
}) {
  const { colors, spacing } = useTheme();
  const newestFirst = useMemo(() => [...rows].reverse(), [rows]);
  return (
    <FlatList
      inverted
      data={newestFirst}
      keyExtractor={(row) => row.key}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      onEndReached={onLoadOlder}
      onEndReachedThreshold={0.4}
      contentContainerStyle={{ paddingVertical: spacing.sm }}
      ListFooterComponent={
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
      }
      renderItem={({ item }) => {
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
          default:
            return (
              <MessageRow
                message={item.message}
                grouped={item.grouped}
                names={namesOf(item.message)}
                now={now}
                canReact={canReact}
                onLongPress={onLongPress}
                {...(onOpenThread === undefined ? {} : { onOpenThread })}
                onToggleReaction={onToggleReaction}
                onRetrySlack={onRetrySlack}
              />
            );
        }
      }}
      style={styles.fill}
    />
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
