import * as Clipboard from "expo-clipboard";
import { Alert, Pressable, StyleSheet, View } from "react-native";
import { type MessageMenu, quickReactions } from "../lib/messageModel.ts";
import type { Message } from "../lib/wire.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import { Divider } from "../ui/Divider.tsx";
import { Sheet } from "../ui/Sheet.tsx";

/**
 * The long-press sheet of a message: the quick reactions, then Reply in
 * thread, Copy text, Edit, Delete (after a question) and Mark unread, as
 * `messageMenu` offers them for the person.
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
  const { colors, radii, spacing } = useTheme();
  const visible = message !== null && menu !== null;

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
    readonly shown: boolean;
    readonly destructive?: boolean;
    readonly onPress: () => void;
  }> = [
    {
      label: "Reply in thread",
      shown: menu?.reply === true && onReply !== undefined,
      onPress: act((target) => onReply?.(target)),
    },
    {
      label: "Copy text",
      shown: menu?.copy === true,
      onPress: act(() => {
        void Clipboard.setStringAsync(copyText).catch(() => undefined);
      }),
    },
    { label: "Edit message", shown: menu?.edit === true, onPress: act(onEdit) },
    {
      label: "Mark unread from here",
      shown: menu?.markUnread === true && onMarkUnread !== undefined,
      onPress: act((target) => onMarkUnread?.(target)),
    },
    {
      label: "Delete message",
      shown: menu !== null && menu.delete !== null,
      destructive: true,
      onPress: confirmDelete,
    },
  ];

  return (
    <Sheet visible={visible} title="Message" onClose={onClose}>
      {menu?.react === true ? (
        <View style={[styles.reactions, { gap: spacing.sm }]}>
          {quickReactions.map((emoji) => (
            <Pressable
              key={emoji}
              accessibilityRole="button"
              accessibilityLabel={`React with ${emoji}`}
              onPress={act((target) => onReact(target, emoji))}
              style={({ pressed }) => [
                styles.reaction,
                {
                  borderRadius: radii.lg,
                  backgroundColor: pressed ? colors.hover : colors.surface,
                  borderColor: colors.border,
                },
              ]}
            >
              <AppText variant="title">{emoji}</AppText>
            </Pressable>
          ))}
        </View>
      ) : null}
      <View
        style={[
          styles.list,
          { backgroundColor: colors.surface, borderColor: colors.border, borderRadius: radii.lg },
        ]}
      >
        {items
          .filter((item) => item.shown)
          .map((item, index) => (
            <View key={item.label}>
              {index === 0 ? null : <Divider />}
              <Pressable
                accessibilityRole="button"
                onPress={item.onPress}
                style={({ pressed }) => [
                  { padding: spacing.lg, backgroundColor: pressed ? colors.hover : "transparent" },
                ]}
              >
                <AppText color={item.destructive === true ? "problem" : "onSurface"}>
                  {item.label}
                </AppText>
              </Pressable>
            </View>
          ))}
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  reactions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between" },
  reaction: {
    width: 48,
    height: 48,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
  },
  list: { borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
});
