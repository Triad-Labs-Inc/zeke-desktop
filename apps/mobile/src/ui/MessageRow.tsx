import { slackNotSentSentence, slackRetryHelps } from "@zeke/shared/slackNotSent";
import { memo } from "react";
import { type AccessibilityActionEvent, Pressable, StyleSheet, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import type { QueuedMessage } from "../lib/cacheDb.ts";
import {
  authorNameOf,
  authorTintKeyOf,
  eventText,
  isDeleted,
  type MentionNames,
  reactionAccessibilityLabel,
  replierAvatars,
  replyCountLabel,
  timeLabel,
  unsentLabel,
  visibleLinkPreviewsOf,
  agentLineOf,
} from "../lib/messageModel.ts";
import { pinnedLine } from "../lib/pinsModel.ts";
import { relativeTimeLabel } from "../lib/sidebarModel.ts";
import type { LinkPreview, Message } from "../lib/wire.ts";
import { openLink } from "../platform/openLink.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import { Avatar } from "./Avatar.tsx";
import { DocMessageCard } from "./DocMessageCard.tsx";
import { Pin } from "./icons.ts";
import { MessageBody } from "./MessageBody.tsx";
import { MessageFiles } from "./MessageFiles.tsx";
import { SlackMark } from "./SlackMark.tsx";

const avatarSize = 36;
const messageAccessibilityActions = [{ name: "longpress", label: "Message actions" }];

/** A day separator in quiet capitals between hairlines, or the New line above the first unread message. */
export const StreamDivider = memo(function StreamDivider({
  label,
  unread,
}: {
  readonly label: string;
  readonly unread: boolean;
}) {
  const { colors, spacing } = useTheme();
  const ink = unread ? colors.onSurface : colors.secondary;
  return (
    <View
      accessibilityRole="header"
      style={[
        styles.divider,
        { paddingHorizontal: spacing.gutter, paddingVertical: 14, gap: spacing.md },
      ]}
    >
      <View
        style={[styles.rule, { backgroundColor: unread ? colors.borderStrong : colors.border }]}
      />
      <AppText variant="label" style={[styles.upper, { color: ink }]}>
        {label}
      </AppText>
      <View
        style={[styles.rule, { backgroundColor: unread ? colors.borderStrong : colors.border }]}
      />
    </View>
  );
});

function PreviewCard({ preview }: { readonly preview: LinkPreview }) {
  const { colors, spacing } = useTheme();
  if (preview.state === "loading") {
    return (
      <View style={[styles.card, { borderColor: colors.border, backgroundColor: colors.surface }]}>
        <AppText variant="footnote" color="secondary">
          Loading preview…
        </AppText>
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="link"
      onPress={() => openLink(preview.url)}
      style={[
        styles.card,
        { borderColor: colors.border, gap: spacing.xs, backgroundColor: colors.surface },
      ]}
    >
      <View style={styles.slackMeta}>
        {preview.source === "slack" ? <SlackMark size={11} /> : null}
        <AppText variant="caption" color="secondary" numberOfLines={1} style={styles.shrink}>
          {preview.source === "slack"
            ? preview.siteName
              ? `Preview from Slack · ${preview.siteName}`
              : "Preview from Slack"
            : (preview.siteName ?? preview.url)}
        </AppText>
      </View>
      {preview.title === undefined ? null : (
        <AppText variant="callout" numberOfLines={2}>
          {preview.title}
        </AppText>
      )}
      {preview.description === undefined ? null : (
        <AppText variant="footnote" color="secondary" numberOfLines={3}>
          {preview.description}
        </AppText>
      )}
    </Pressable>
  );
}

/**
 * One message of a list: its author and time (unless it continues a run),
 * its text or the tombstone, its previews, reactions, thread line and
 * Slack state. A history line is one quiet sentence. A pinned message sits
 * on the notice grey between hairlines, with "Pinned by Ada · Dec 3"
 * above it: never a coloured stripe at its side.
 */
export const MessageRow = memo(function MessageRow({
  message,
  grouped,
  names,
  now,
  canReact,
  showLinkPreviews,
  onLongPress,
  onOpenThread,
  onToggleReaction,
  onRetrySlack,
  inset,
}: {
  readonly message: Message;
  readonly grouped: boolean;
  readonly names: MentionNames;
  readonly now: number;
  readonly canReact: boolean;
  readonly showLinkPreviews: boolean;
  readonly onLongPress: (message: Message) => void;
  /** Opens the message's thread; missing in a thread, where replies have none. */
  readonly onOpenThread?: (message: Message) => void;
  readonly onToggleReaction: (message: Message, emoji: string) => void;
  readonly onRetrySlack: (message: Message) => void;
  /** The row's side padding: the stream's gutter unless said, such as none inside the thread's parent card. */
  readonly inset?: number;
}) {
  const { colors, spacing } = useTheme();
  const side = inset ?? spacing.gutter;
  const author = authorNameOf(message);
  if (message.event !== null) {
    return (
      <View style={{ paddingHorizontal: side, paddingVertical: spacing.xs }}>
        <AppText variant="footnote" color="secondary" align="center">
          {eventText(message.event, author)}
        </AppText>
      </View>
    );
  }
  const deleted = isDeleted(message);
  const pin = deleted ? null : (message.pinned ?? null);
  const pinLine = pin === null ? null : pinnedLine(pin, now);
  // A doc card is never edited, deleted, reacted to or replied to; its sheet still saves and pins it.
  const card = deleted ? undefined : message.docShared;
  const company = message.slackAuthor?.company ?? null;
  const reactions = message.reactions ?? [];
  const thread = message.thread;
  const createdTime = timeLabel(Date.parse(message.createdAt));
  const openActions = () => onLongPress(message);
  const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
    if (event.nativeEvent.actionName === "longpress") {
      openActions();
    }
  };
  const headerLabel = [
    author,
    ...(message.slackAuthor !== undefined && message.slackAuthor !== null
      ? [company === null ? "Slack" : `Slack, ${company}`]
      : []),
    createdTime,
    ...(pinLine === null ? [] : [pinLine]),
  ].join(", ");
  const agentLine = agentLineOf(message);
  return (
    <Pressable
      accessible={false}
      onLongPress={openActions}
      delayLongPress={300}
      style={({ pressed }) => [
        styles.row,
        {
          paddingHorizontal: side,
          paddingTop: grouped && pin === null ? 3 : pin === null ? 14 : 8,
          paddingBottom: pin === null ? 3 : 8,
          gap: spacing.md,
          backgroundColor: pressed ? colors.hover : pin === null ? "transparent" : colors.notice,
        },
        pin === null
          ? null
          : {
              borderTopWidth: StyleSheet.hairlineWidth,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderColor: colors.border,
              marginTop: grouped ? 2 : 6,
            },
      ]}
    >
      <View style={{ width: avatarSize }} importantForAccessibility="no-hide-descendants">
        {grouped ? null : (
          <Avatar
            name={author}
            tintKey={authorTintKeyOf(message)}
            size={avatarSize}
            shape="circle"
          />
        )}
      </View>
      <View style={[styles.content, styles.breathe]}>
        {pinLine === null ? null : (
          <View
            importantForAccessibility="no-hide-descendants"
            accessibilityElementsHidden
            style={[styles.header, { gap: spacing.xs }]}
          >
            <Pin size={12} color={colors.secondary} strokeWidth={iconStroke.regular} />
            <AppText variant="caption" color="secondary" numberOfLines={1} style={styles.shrink}>
              {pinLine}
            </AppText>
          </View>
        )}
        {grouped ? null : (
          <View
            accessible
            accessibilityLabel={headerLabel}
            accessibilityActions={messageAccessibilityActions}
            onAccessibilityAction={handleAccessibilityAction}
            style={[styles.header, { gap: spacing.sm }]}
          >
            <AppText variant="callout" numberOfLines={1} style={styles.shrink}>
              {author}
            </AppText>
            {message.slackAuthor === undefined || message.slackAuthor === null ? null : (
              <View style={styles.slackMeta}>
                <SlackMark size={11} />
                {company === null ? null : (
                  <AppText variant="caption" color="secondary" numberOfLines={1}>
                    {company}
                  </AppText>
                )}
              </View>
            )}
            <AppText variant="caption" color="secondary">
              {createdTime}
            </AppText>
          </View>
        )}
        {message.reply !== null && message.reply.alsoInChannel ? (
          <AppText variant="footnote" color="secondary" numberOfLines={1}>
            {message.reply.parentExcerpt === ""
              ? "Replied to a thread"
              : `Replied to a thread: ${message.reply.parentExcerpt}${message.reply.parentExcerptCut ? "…" : ""}`}
          </AppText>
        ) : null}
        {deleted ? (
          <View
            accessible
            accessibilityLabel="This message was deleted."
            accessibilityActions={messageAccessibilityActions}
            onAccessibilityAction={handleAccessibilityAction}
          >
            <AppText color="secondary" style={styles.italic}>
              This message was deleted.
            </AppText>
          </View>
        ) : card !== undefined ? (
          <DocMessageCard card={card} onMessageActions={openActions} />
        ) : message.text === "" ? null : (
          <MessageBody text={message.text} names={names} onMessageActions={openActions} />
        )}
        {!deleted && message.editedAt !== undefined && message.editedAt !== null ? (
          <AppText variant="caption" color="secondary">
            (edited)
          </AppText>
        ) : null}
        {agentLine === undefined ? null : (
          <AppText variant="caption" color="secondary">
            {agentLine}
          </AppText>
        )}
        {deleted ? null : (
          <MessageFiles
            channelId={message.channelId}
            files={message.files ?? []}
            slackFiles={message.slackFiles ?? []}
            onMessageActions={openActions}
          />
        )}
        {(message.filesNotCopied ?? 0) > 0 ? (
          <AppText variant="footnote" color="secondary">
            {`${message.filesNotCopied === 1 ? "1 file was" : `${String(message.filesNotCopied ?? 0)} files were`} not carried over.`}
          </AppText>
        ) : null}
        {visibleLinkPreviewsOf(message, showLinkPreviews).map((preview) => (
          <PreviewCard key={String(preview.position)} preview={preview} />
        ))}
        {reactions.length === 0 ? null : (
          <View style={[styles.reactions, { gap: spacing.xs }]}>
            {reactions.map((reaction) => (
              <Pressable
                key={reaction.emoji}
                accessibilityRole="button"
                accessibilityLabel={reactionAccessibilityLabel(reaction)}
                accessibilityState={{ selected: reaction.reacted, disabled: !canReact }}
                disabled={!canReact}
                onPress={() => onToggleReaction(message, reaction.emoji)}
                style={[
                  styles.pill,
                  {
                    borderColor: reaction.reacted ? colors.action : colors.border,
                    backgroundColor: reaction.reacted ? colors.actionSoft : colors.surface,
                    gap: spacing.xs,
                  },
                ]}
              >
                <AppText variant="footnote">{reaction.emoji}</AppText>
                <AppText variant="caption" color={reaction.reacted ? "action" : "secondary"}>
                  {String(reaction.count)}
                </AppText>
              </Pressable>
            ))}
          </View>
        )}
        {thread !== null && onOpenThread !== undefined ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${replyCountLabel(thread.replyCount)}, open thread`}
            onPress={() => onOpenThread(message)}
            style={[styles.thread, { gap: spacing.sm, paddingVertical: spacing.xs }]}
          >
            <Svg
              width={18}
              height={18}
              viewBox="0 0 18 18"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
            >
              <Path
                d="M 3 0 L 3 9 Q 3 15 9 15 L 17 15"
                stroke={colors.border}
                strokeWidth={1.5}
                strokeLinecap="round"
                fill="none"
              />
            </Svg>
            <View style={styles.repliers}>
              {replierAvatars(thread.recentRepliers ?? []).map((replier, index) => (
                <View
                  key={`${replier.name}-${String(index)}`}
                  style={index === 0 ? null : styles.stacked}
                >
                  <Avatar name={replier.name} tintKey={replier.tintKey} size={20} shape="circle" />
                </View>
              ))}
            </View>
            <AppText variant="footnote" color="onSurface" style={styles.bold}>
              {replyCountLabel(thread.replyCount)}
            </AppText>
            <AppText variant="caption" color="secondary">
              {`Last reply ${relativeTimeLabel(Date.parse(thread.lastReplyAt), now)}`}
            </AppText>
          </Pressable>
        ) : null}
        {message.slackNotSent === true ? (
          <View style={[styles.header, { gap: spacing.sm }]}>
            <AppText variant="footnote" color="problem" style={styles.shrink}>
              {message.slackPending === true
                ? "Sending to Slack…"
                : `Not sent to Slack. ${slackNotSentSentence(message.slackNotSentReason ?? null)}`}
            </AppText>
            {message.slackPending !== true &&
            slackRetryHelps(message.slackNotSentReason ?? null) ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => onRetrySlack(message)}
                hitSlop={8}
              >
                <AppText variant="footnote" color="problem" style={styles.action}>
                  Try again
                </AppText>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>
    </Pressable>
  );
});

/** A message written here and not saved yet: "Waiting to send", "Sending…", or "Not sent" with Retry and Discard. */
export const UnsentRow = memo(function UnsentRow({
  entry,
  names,
  connected,
  onRetry,
  onDiscard,
}: {
  readonly entry: QueuedMessage;
  readonly names: MentionNames;
  readonly connected: boolean;
  readonly onRetry: (clientMessageId: string) => void;
  readonly onDiscard: (clientMessageId: string) => void;
}) {
  const { spacing } = useTheme();
  const failed = entry.status === "failed";
  return (
    <View
      style={[
        styles.row,
        { paddingHorizontal: spacing.gutter, paddingVertical: spacing.xs, gap: spacing.md },
      ]}
    >
      <View style={{ width: avatarSize }} />
      <View style={[styles.content, styles.breathe]}>
        {entry.body.trim() === "" ? null : <MessageBody text={entry.body} names={names} muted />}
        {entry.files.length === 0 ? null : (
          <AppText variant="footnote" color="secondary" numberOfLines={2}>
            {entry.files.length === 1
              ? (entry.files[0]?.name ?? "1 file")
              : `${String(entry.files.length)} files`}
          </AppText>
        )}
        <View style={[styles.header, { gap: spacing.md }]}>
          <AppText variant="caption" color={failed ? "problem" : "secondary"} style={styles.shrink}>
            {failed && entry.error !== null
              ? `${unsentLabel(entry, connected)}. ${entry.error}`
              : unsentLabel(entry, connected)}
          </AppText>
          {failed ? (
            <>
              <Pressable
                accessibilityRole="button"
                onPress={() => onRetry(entry.clientMessageId)}
                hitSlop={8}
              >
                <AppText variant="caption" color="problem" style={styles.action}>
                  Retry
                </AppText>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => onDiscard(entry.clientMessageId)}
                hitSlop={8}
              >
                <AppText variant="caption" color="secondary" style={styles.action}>
                  Discard
                </AppText>
              </Pressable>
            </>
          ) : null}
        </View>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "flex-start" },
  content: { flex: 1, minWidth: 0 },
  breathe: { gap: 5 },
  header: { flexDirection: "row", alignItems: "center", flexWrap: "wrap" },
  slackMeta: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1 },
  shrink: { flexShrink: 1 },
  italic: { fontStyle: "italic" },
  bold: { fontWeight: "600" },
  action: { fontWeight: "600", textDecorationLine: "underline" },
  divider: { flexDirection: "row", alignItems: "center" },
  rule: { flex: 1, height: StyleSheet.hairlineWidth },
  upper: { textTransform: "uppercase" },
  card: { borderWidth: StyleSheet.hairlineWidth * 2, borderRadius: 14, padding: 12 },
  reactions: { flexDirection: "row", flexWrap: "wrap" },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: StyleSheet.hairlineWidth * 2,
    borderRadius: 14,
    minHeight: 28,
    paddingHorizontal: 9,
  },
  thread: { flexDirection: "row", alignItems: "center" },
  repliers: { flexDirection: "row" },
  stacked: { marginLeft: -6 },
});
