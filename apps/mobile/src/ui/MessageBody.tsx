import { type MessageBlock, type MessageInline, parseMessage } from "@zeke/shared/messageMarkdown";
import { type ReactNode, useMemo } from "react";
import {
  type AccessibilityActionEvent,
  StyleSheet,
  Text,
  type TextStyle,
  View,
} from "react-native";
import { type MentionNames, mentionLook } from "../lib/messageModel.ts";
import { openLink } from "../platform/openLink.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { platformFontFamilies } from "../theme/fonts.ts";

/**
 * A message's text, drawn from the tree `parseMessage` reads (the one
 * Markdown rule every app shares): bold, italics, strikethrough, inline
 * code, code blocks, quotes, lists, links (opened only through
 * `openLink`'s allowlist), and mention chips. Never HTML: every piece is
 * a React Native `Text`.
 */
export function MessageBody({
  text,
  names,
  muted = false,
  onMessageActions,
}: {
  readonly text: string;
  readonly names: MentionNames;
  /** Drawn in the secondary ink: a message not sent yet. */
  readonly muted?: boolean;
  /** Exposed as a VoiceOver custom action on each text block. */
  readonly onMessageActions?: () => void;
}) {
  const theme = useTheme();
  const { colors, spacing, radii, typography } = theme;
  const blocks = useMemo(() => parseMessage(text), [text]);
  const ink = muted ? colors.secondary : colors.onSurface;
  const base: TextStyle = { ...typography.body, color: ink };
  const actionProps =
    onMessageActions === undefined
      ? {}
      : {
          accessibilityActions: [{ name: "longpress", label: "Message actions" }],
          onAccessibilityAction: (event: AccessibilityActionEvent) => {
            if (event.nativeEvent.actionName === "longpress") {
              onMessageActions();
            }
          },
        };

  const inlines = (pieces: ReadonlyArray<MessageInline>, key: string): ReactNode =>
    pieces.map((piece, index) => {
      const at = `${key}.${index}`;
      switch (piece.kind) {
        case "text":
          return piece.text;
        case "code":
          return (
            <Text
              key={at}
              style={[styles.code, { backgroundColor: colors.surfaceMuted, color: ink }]}
            >
              {piece.code}
            </Text>
          );
        case "bold":
          return (
            <Text key={at} style={styles.bold}>
              {inlines(piece.children, at)}
            </Text>
          );
        case "italic":
          return (
            <Text key={at} style={styles.italic}>
              {inlines(piece.children, at)}
            </Text>
          );
        case "strike":
          return (
            <Text key={at} style={styles.strike}>
              {inlines(piece.children, at)}
            </Text>
          );
        case "link":
          return (
            <Text
              key={at}
              accessibilityRole="link"
              onPress={() => openLink(piece.url)}
              style={[styles.link, { color: colors.tertiaryInk }]}
            >
              {inlines(piece.children, at)}
            </Text>
          );
        default: {
          const look = mentionLook(piece.mention, names);
          if (look.chip === "plain") {
            return look.label;
          }
          const chipStyle: TextStyle =
            look.chip === "you"
              ? { backgroundColor: colors.tertiary, color: colors.primaryForeground }
              : look.chip === "other"
                ? { backgroundColor: colors.highlight, color: colors.mention }
                : { backgroundColor: colors.surfaceMuted, color: colors.onSurface };
          return (
            <Text key={at}>
              <Text style={[styles.chip, chipStyle]}>{` ${look.label} `}</Text>
              {look.chip === "slack" ? (
                <Text style={[typography.caption, { color: colors.secondary }]}>
                  {look.company === null ? " Slack" : ` Slack · ${look.company}`}
                </Text>
              ) : null}
            </Text>
          );
        }
      }
    });

  const block = (item: MessageBlock, index: number): ReactNode => {
    const key = String(index);
    switch (item.kind) {
      case "paragraph":
        return (
          <Text key={key} selectable style={base} {...actionProps}>
            {inlines(item.children, key)}
          </Text>
        );
      case "code-block":
        return (
          <View
            key={key}
            style={[
              styles.codeBlock,
              {
                backgroundColor: colors.surfaceMuted,
                borderColor: colors.border,
                borderRadius: radii.md,
                padding: spacing.sm,
              },
            ]}
          >
            <Text
              selectable
              style={[styles.code, { ...typography.footnote, color: ink }]}
              {...actionProps}
            >
              {item.code}
            </Text>
          </View>
        );
      case "quote":
        return (
          <View
            key={key}
            style={[styles.quote, { borderLeftColor: colors.border, paddingLeft: spacing.sm }]}
          >
            <Text selectable style={[base, { color: colors.secondary }]} {...actionProps}>
              {inlines(item.children, key)}
            </Text>
          </View>
        );
      default:
        return (
          <View key={key} style={{ gap: spacing.xs / 2 }}>
            {item.items.map((entry, position) => (
              <View key={String(position)} style={[styles.listItem, { gap: spacing.sm }]}>
                <Text style={[base, { color: colors.secondary }]}>
                  {item.ordered ? `${item.start + position}.` : "•"}
                </Text>
                <Text selectable style={[base, styles.listText]} {...actionProps}>
                  {inlines(entry, `${key}.${position}`)}
                </Text>
              </View>
            ))}
          </View>
        );
    }
  };

  return <View style={{ gap: spacing.xs }}>{blocks.map(block)}</View>;
}

const styles = StyleSheet.create({
  bold: { fontWeight: "700" },
  italic: { fontStyle: "italic" },
  strike: { textDecorationLine: "line-through" },
  link: { textDecorationLine: "underline" },
  code: { fontFamily: platformFontFamilies.mono, fontSize: 14 },
  codeBlock: { borderWidth: StyleSheet.hairlineWidth },
  quote: { borderLeftWidth: 3 },
  listItem: { flexDirection: "row" },
  listText: { flex: 1 },
  chip: { fontWeight: "600", borderRadius: 4, overflow: "hidden" },
});
