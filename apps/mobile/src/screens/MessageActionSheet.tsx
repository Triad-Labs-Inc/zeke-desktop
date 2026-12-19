import * as Clipboard from "expo-clipboard";
import { useState } from "react";
import { Alert, Pressable, StyleSheet, View } from "react-native";
import {
  authorNameOf,
  authorTintKeyOf,
  isDeleted,
  type MessageMenu,
  messagePreviewLine,
  quickReactions,
  timeLabel,
} from "../lib/messageModel.ts";
import type { Message } from "../lib/wire.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Avatar } from "../ui/Avatar.tsx";
import { CompactSheet } from "../ui/CompactSheet.tsx";
import { Divider } from "../ui/Divider.tsx";
import { Copy, type Icon, Mail, MessageSquareText, Pencil, Trash2 } from "../ui/icons.ts";

/**
 * The long-press sheet of a message: the message it acts on, the quick
 * reactions, then Reply in thread, Copy text, Edit, Mark unread and Delete
 * (after a question), as `messageMenu` offers them for the person.
 */
export function MessageActionSheet({
  message,
  menu,
  copyText,
  onClose,
  onReact,
  onReply,
  onEdit,
  onDelete,
  onMarkUnread,
}: {
  /** The message the sheet is for; `null` hides it. */
  readonly message: Message | null;
  readonly menu: MessageMenu | null;
  /** The text Copy puts on the clipboard, mentions written as names. */
  readonly copyText: string;
  readonly onClose: () => void;
  readonly onReact: (message: Message, emoji: string) => void;
  /** Missing in a thread, where a reply has no thread of its own. */
  readonly onReply?: (message: Message) => void;
  readonly onEdit: (message: Message) => void;
  readonly onDelete: (message: Message) => void;
  /** Missing in a thread: only the main list has a read position. */
  readonly onMarkUnread?: (message: Message) => void;
}) {
  const { colors, spacing } = useTheme();
  const visible = message !== null && menu !== null;
  // The sheet keeps showing what it was opened for while it fades out.
  const [shown, setShown] = useState<{
    readonly message: Message;
    readonly menu: MessageMenu;
    readonly copyText: string;
  } | null>(null);
  if (
    message !== null &&
    menu !== null &&
    (shown?.message !== message || shown.copyText !== copyText)
  ) {
    setShown({ message, menu, copyText });
  }
  const shownMessage = visible ? message : (shown?.message ?? null);
  const shownMenu = visible ? menu : (shown?.menu ?? null);
  const shownCopyText = visible ? copyText : (shown?.copyText ?? "");

  const act = (work: (target: Message) => void) => () => {
    if (message === null) {
      return;
    }
    onClose();
    work(message);
  };

  /** Asks first, over the sheet; the sheet closes only once the person chose Delete. */
  const confirmDelete = () => {
    const target = message;
    if (target === null) {
      return;
    }
    Alert.alert(
      "Delete message?",
      menu?.delete === "moderator"
        ? "This deletes it for everyone in the channel. It can't be undone."
        : "This can't be undone.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => {
            onClose();
            onDelete(target);
          },
        },
      ],
    );
  };

  const items: ReadonlyArray<{
    readonly label: string;
    readonly Glyph: Icon;
    readonly shown: boolean;
    readonly destructive?: boolean;
    readonly onPress: () => void;
  }> = [
    {
      label: "Reply in thread",
      Glyph: MessageSquareText,
      shown: shownMenu?.reply === true && onReply !== undefined,
      onPress: act((target) => onReply?.(target)),
    },
    {
      label: "Copy text",
      Glyph: Copy,
      shown: shownMenu?.copy === true,
      onPress: act(() => {
        void Clipboard.setStringAsync(copyText).catch(() => undefined);
      }),
    },
    { label: "Edit message", Glyph: Pencil, shown: shownMenu?.edit === true, onPress: act(onEdit) },
    {
      label: "Mark unread from here",
      Glyph: Mail,
      shown: shownMenu?.markUnread === true && onMarkUnread !== undefined,
      onPress: act((target) => onMarkUnread?.(target)),
    },
    {
      label: "Delete message",
      Glyph: Trash2,
      shown: shownMenu !== null && shownMenu.delete !== null,
      destructive: true,
      onPress: confirmDelete,
    },
  ];
  const shownItems = items.filter((item) => item.shown);
  const author = shownMessage === null ? "" : authorNameOf(shownMessage);
  const time = shownMessage === null ? "" : timeLabel(Date.parse(shownMessage.createdAt));
  const preview = shownMessage === null ? "" : messagePreviewLine(shownMessage, shownCopyText);

  return (
    <CompactSheet visible={visible} onClose={onClose}>
      {shownMessage === null ? null : (
        <View
          accessible
          accessibilityLabel={`Message from ${author}, ${time}: ${preview}`}
          style={[
            styles.preview,
            {
              backgroundColor: colors.surfacePaper,
              borderColor: colors.border,
              padding: spacing.md,
              gap: spacing.md,
            },
          ]}
        >
          <Avatar name={author} tintKey={authorTintKeyOf(shownMessage)} size={32} shape="circle" />
          <View style={styles.previewText}>
            <View style={[styles.byline, { gap: spacing.sm }]}>
              <AppText variant="footnote" numberOfLines={1} style={[styles.bold, styles.shrink]}>
                {author}
              </AppText>
              <AppText variant="caption" color="secondary">
                {time}
              </AppText>
            </View>
            <AppText
              variant="footnote"
              color="secondary"
              numberOfLines={2}
              style={isDeleted(shownMessage) ? styles.italic : null}
            >
              {preview}
            </AppText>
          </View>
        </View>
      )}
      {shownMenu?.react === true ? (
        <View style={[styles.reactions, { gap: 6 }]}>
          {quickReactions.map((emoji) => (
            <Pressable
              key={emoji}
              accessibilityRole="button"
              accessibilityLabel={`React with ${emoji}`}
              onPress={act((target) => onReact(target, emoji))}
              style={({ pressed }) => [
                styles.reaction,
                {
                  backgroundColor: pressed ? colors.hover : colors.surfacePaper,
                  borderColor: colors.border,
                },
              ]}
            >
              <AppText variant="title" maxFontSizeMultiplier={1.3}>
                {emoji}
              </AppText>
            </Pressable>
          ))}
        </View>
      ) : null}
      {shownItems.length === 0 ? null : (
        <View style={[styles.list, { borderColor: colors.border }]}>
          {shownItems.map((item, index) => {
            const destructive = item.destructive === true;
            return (
              <View key={item.label}>
                {index === 0 ? null : <Divider inset={52} />}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={item.label}
                  onPress={item.onPress}
                  style={({ pressed }) => [
                    styles.item,
                    {
                      paddingHorizontal: spacing.lg,
                      gap: spacing.md,
                      backgroundColor: pressed ? colors.hover : "transparent",
                    },
                  ]}
                >
                  <item.Glyph
                    size={20}
                    color={destructive ? colors.problem : colors.secondary}
                    strokeWidth={iconStroke.regular}
                  />
                  <AppText color={destructive ? "problem" : "onSurface"}>{item.label}</AppText>
                </Pressable>
              </View>
            );
          })}
        </View>
      )}
    </CompactSheet>
  );
}

const styles = StyleSheet.create({
  preview: {
    flexDirection: "row",
    alignItems: "flex-start",
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  previewText: { flex: 1, minWidth: 0, gap: 2 },
  byline: { flexDirection: "row", alignItems: "center" },
  bold: { fontWeight: "600" },
  shrink: { flexShrink: 1 },
  italic: { fontStyle: "italic" },
  reactions: { flexDirection: "row" },
  reaction: {
    flex: 1,
    height: 48,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
  },
  list: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  item: { flexDirection: "row", alignItems: "center", minHeight: 50 },
});
