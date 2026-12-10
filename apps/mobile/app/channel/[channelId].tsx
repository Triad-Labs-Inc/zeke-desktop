import { archivedChannelRefusal } from "@zeke/shared/workspacePermissions";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { KeyboardAvoidingView, Pressable, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { toTypedText } from "../../src/lib/mentionPicker.ts";
import { copiedText, messageMenu, streamRows, targetNotice } from "../../src/lib/messageModel.ts";
import { messageTargetOf } from "../../src/lib/searchModel.ts";
import { channelAccessibilityName, historyTitle } from "../../src/lib/slackModel.ts";
import type { Message } from "../../src/lib/wire.ts";
import { ChannelNotifySheet } from "../../src/screens/ChannelNotifySheet.tsx";
import { ChatStream } from "../../src/screens/ChatStream.tsx";
import { MessageActionSheet } from "../../src/screens/MessageActionSheet.tsx";
import { useAttachments } from "../../src/screens/useAttachments.ts";
import { useChatPlace } from "../../src/screens/useChatPlace.ts";
import { usePushFocus } from "../../src/screens/usePushFocus.ts";
import { useWorkspace } from "../../src/state/AppSessionProvider.tsx";
import { useChannelChat } from "../../src/state/useChat.ts";
import type { ActionResult } from "../../src/state/workspaceController.ts";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../src/theme/tokens.ts";
import { AppText } from "../../src/ui/AppText.tsx";
import { BackButton } from "../../src/ui/BackButton.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { Button } from "../../src/ui/Button.tsx";
import { Bell, BellOff, Star } from "../../src/ui/icons.ts";
import { QuietLabel } from "../../src/ui/Marks.tsx";
import { type ComposerEdit, MessageComposer } from "../../src/ui/MessageComposer.tsx";
import { RowAvatar } from "../../src/ui/RowAvatar.tsx";
import { useMinuteClock } from "../../src/ui/useMinuteClock.ts";

/**
 * A channel or conversation: its messages, and the box to write in it.
 * `?messageId=` (a search hit) opens it at that message.
 */
export default function ChannelScreen() {
  const params = useLocalSearchParams<{ channelId: string; messageId?: string }>();
  const { channelId } = params;
  const targetMessageId = messageTargetOf(params.messageId, undefined)?.messageId ?? null;
  return (
    <ChannelChat
      key={`${channelId} ${targetMessageId ?? ""}`}
      channelId={channelId}
      targetMessageId={targetMessageId}
    />
  );
}

function ChannelChat({
  channelId,
  targetMessageId,
}: {
  readonly channelId: string;
  readonly targetMessageId: string | null;
}) {
  const router = useRouter();
  const { colors, spacing } = useTheme();
  const { chat, actions } = useChannelChat(channelId, targetMessageId);
  const place = useChatPlace(channelId, chat);
  const { workspace, actions: workspaceActions } = useWorkspace();
  const [choosingNotify, setChoosingNotify] = useState(false);
  usePushFocus(channelId);
  const { attachments, sendWith } = useAttachments(channelId, null);
  const notify = workspace.notify.get(channelId) ?? "usual";
  const [selected, setSelected] = useState<Message | null>(null);
  const [editing, setEditing] = useState<ComposerEdit | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [targetDismissed, setTargetDismissed] = useState(false);
  const { row, isChannel, isMember, canPost, viewerId } = place;
  const notFound = targetDismissed ? null : targetNotice(chat.target);

  useEffect(() => {
    if (chat.status === "closed") {
      router.back();
    }
  }, [chat.status, router]);

  const searchSlack = useCallback(
    (query: string) => {
      void actions.searchSlackPeople(query);
    },
    [actions],
  );

  const report = (result: Promise<ActionResult>) => {
    void result.then((done) => setProblem(done.ok ? null : done.problem));
  };

  const openThread = (message: Message) =>
    router.push(
      `/channel/${encodeURIComponent(channelId)}/thread/${encodeURIComponent(message.id)}`,
    );

  const startEdit = (message: Message) => {
    const typed = toTypedText(message.text, place.namesOf(message), isChannel);
    setEditing({
      messageId: message.id,
      text: typed.text,
      picked: typed.picked,
      savedText: message.text,
    });
  };

  const now = useMinuteClock();
  const rows = streamRows(chat.messages, chat.unsent, {
    viewerId,
    unreadAfterSequence: chat.unreadAfterSequence,
    now,
  });
  const menu =
    selected === null
      ? null
      : messageMenu(selected, {
          viewerId,
          role: place.role,
          isChannel,
          isMember,
          canPost,
          inMainList: true,
        });
  const archived = place.isArchived;
  const canJoin =
    !isMember && !archived && place.channel !== undefined && place.channel.visibility === "public";

  // A linked channel's copy still running says so, calmly, under its name.
  const copying = place.channel?.slack?.history;
  const headerCaption =
    place.typing ?? row?.company ?? (copying?.state === "copying" ? historyTitle(copying) : null);
  // The button reads in place of its children, so it names the caption too.
  const detailsLabel =
    row === undefined
      ? null
      : [
          place.channel === undefined
            ? [
                `#${row.title}`,
                ...(row.slack ? ["synced with Slack"] : []),
                ...(row.external ? ["shared with another company"] : []),
              ].join(", ")
            : channelAccessibilityName(place.channel),
          ...(headerCaption === null ? [] : [headerCaption]),
          "channel details",
        ].join(", ");

  const headerTitle =
    row === undefined ? null : (
      <>
        <RowAvatar kind={row.kind} isPrivate={row.isPrivate} people={row.avatarPeople} size={28} />
        <View style={styles.fill}>
          <View style={[styles.title, { gap: spacing.xs }]}>
            <AppText variant="headline" numberOfLines={1} style={styles.shrink}>
              {row.kind === "channel" ? `#${row.title}` : row.title}
            </AppText>
            {row.slack ? <QuietLabel label="Slack" accessibilityLabel="Synced with Slack" /> : null}
            {row.external ? (
              <QuietLabel label="EXT" accessibilityLabel="Shared with another company" />
            ) : null}
          </View>
          {headerCaption === null ? null : (
            <AppText variant="caption" color="secondary" numberOfLines={1}>
              {headerCaption}
            </AppText>
          )}
        </View>
      </>
    );

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View
        style={[
          styles.header,
          { paddingHorizontal: spacing.lg, gap: spacing.md, borderBottomColor: colors.border },
        ]}
      >
        <BackButton />
        {row === undefined ? (
          <View style={styles.fill} />
        ) : (
          <>
            {row.kind === "channel" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={detailsLabel ?? undefined}
                accessibilityHint="Opens channel details"
                onPress={() => router.push(`/channel/${encodeURIComponent(channelId)}/details`)}
                style={[styles.title, styles.fill, { gap: spacing.md }]}
              >
                {headerTitle}
              </Pressable>
            ) : (
              <View style={[styles.title, styles.fill, { gap: spacing.md }]}>{headerTitle}</View>
            )}
            {isMember ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  row.muted
                    ? "Notifications, muted"
                    : row.kind === "channel"
                      ? "Notifications for this channel"
                      : "Notifications for this conversation"
                }
                onPress={() => setChoosingNotify(true)}
                hitSlop={4}
                style={styles.headerAction}
              >
                {row.muted ? (
                  <BellOff size={20} color={colors.tertiary} strokeWidth={iconStroke.regular} />
                ) : (
                  <Bell size={20} color={colors.secondary} strokeWidth={iconStroke.regular} />
                )}
              </Pressable>
            ) : null}
            {isMember ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={row.isFavorite ? "Remove from Favorites" : "Add to Favorites"}
                accessibilityState={{ selected: row.isFavorite }}
                onPress={() => report(place.toggleFavorite(row.id))}
                hitSlop={4}
                style={styles.headerAction}
              >
                <Star
                  size={20}
                  color={row.isFavorite ? colors.tertiary : colors.secondary}
                  fill={row.isFavorite ? colors.tertiary : "none"}
                  strokeWidth={iconStroke.regular}
                />
              </Pressable>
            ) : null}
          </>
        )}
      </View>

      <KeyboardAvoidingView behavior="padding" style={styles.fill}>
        <View style={{ paddingHorizontal: spacing.lg, gap: spacing.sm }}>
          {place.live === "reconnecting" ? <Banner tone="offline" message="Reconnecting…" /> : null}
          {place.live === "offline" ? (
            <Banner
              tone="offline"
              message="You're offline. Messages you send wait until you're back."
            />
          ) : null}
          {chat.problem === null ? null : (
            <Banner
              tone="offline"
              message={chat.problem}
              actionLabel="Try again"
              onAction={() => {
                void actions.refresh();
              }}
            />
          )}
          {problem === null ? null : (
            <Banner
              tone="problem"
              message={problem}
              actionLabel="Dismiss"
              onAction={() => setProblem(null)}
            />
          )}
          {notFound === null ? null : (
            <Banner
              tone="info"
              message={notFound}
              actionLabel="Dismiss"
              onAction={() => setTargetDismissed(true)}
            />
          )}
        </View>

        {chat.status === "gone" ? (
          <View style={[styles.center, { padding: spacing.xl }]}>
            <AppText color="secondary" align="center">
              This conversation isn't available any more.
            </AppText>
          </View>
        ) : (
          <ChatStream
            rows={rows}
            loadingOlder={chat.loadingOlder}
            namesOf={place.namesOf}
            unsentNames={place.unsentNames}
            connected={chat.connected}
            now={now}
            canReact={canPost}
            showLinkPreviews={place.showLinkPreviews}
            onLoadOlder={() => {
              void actions.loadOlder();
            }}
            onLongPress={setSelected}
            onOpenThread={openThread}
            onToggleReaction={(message, emoji) => report(actions.toggleReaction(message.id, emoji))}
            onRetrySlack={(message) => report(actions.retrySlack(message.id))}
            onRetryUnsent={(id) => {
              void actions.retryUnsent(id);
            }}
            onDiscardUnsent={(id) => {
              void actions.discardUnsent(id);
            }}
            focusKey={chat.target?.status === "found" ? chat.target.messageId : null}
          />
        )}

        {chat.status === "gone" ? null : archived ? (
          <View
            style={[
              styles.join,
              { padding: spacing.lg, gap: spacing.md, borderTopColor: colors.border },
            ]}
          >
            <AppText color="secondary" align="center">
              {archivedChannelRefusal}
            </AppText>
          </View>
        ) : canJoin ? (
          <View
            style={[
              styles.join,
              { padding: spacing.lg, gap: spacing.md, borderTopColor: colors.border },
            ]}
          >
            <AppText color="secondary" align="center">
              {`Join #${place.channel?.name ?? ""} to post and keep your place.`}
            </AppText>
            <Button
              label="Join channel"
              busy={chat.joining}
              onPress={() => report(actions.join())}
            />
          </View>
        ) : canPost ? (
          <MessageComposer
            draft={chat.draft}
            placeholder={
              row === undefined
                ? "Message"
                : row.kind === "channel"
                  ? `Message #${row.title}`
                  : `Message ${row.title}`
            }
            candidates={place.candidates}
            inChannel={isChannel}
            channelName={place.channel?.name ?? ""}
            peopleInChannel={place.peopleInChannel}
            editing={editing}
            attachments={attachments}
            onChangeDraft={(text) => {
              void actions.saveDraft(text);
            }}
            onSend={(text) => sendWith((files) => actions.send(text, files))}
            onSaveEdit={async (messageId, text) => {
              const result = await actions.editMessage(messageId, text);
              if (result.ok) {
                setEditing(null);
              }
              return result;
            }}
            onCancelEdit={() => setEditing(null)}
            onSearchSlack={searchSlack}
          />
        ) : null}
      </KeyboardAvoidingView>

      <ChannelNotifySheet
        visible={choosingNotify}
        placeName={row === undefined ? "" : row.kind === "channel" ? `#${row.title}` : row.title}
        setting={notify}
        onChange={(setting) => report(workspaceActions.setChannelNotify(channelId, setting))}
        onClose={() => setChoosingNotify(false)}
      />

      <MessageActionSheet
        message={selected}
        menu={menu}
        copyText={selected === null ? "" : copiedText(selected.text, place.namesOf(selected))}
        onClose={() => setSelected(null)}
        onReact={(message, emoji) => report(actions.toggleReaction(message.id, emoji))}
        onReply={openThread}
        onEdit={startEdit}
        onDelete={(message) => report(actions.deleteMessage(message.id))}
        onMarkUnread={(message) => report(actions.markUnreadFrom(message.id))}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 52,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { flexDirection: "row", alignItems: "center" },
  shrink: { flexShrink: 1 },
  headerAction: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  join: { borderTopWidth: StyleSheet.hairlineWidth },
});
