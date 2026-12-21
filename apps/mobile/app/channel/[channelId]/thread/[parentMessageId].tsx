import { archivedChannelRefusal } from "@zeke/shared/workspacePermissions";
import * as Clipboard from "expo-clipboard";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Pressable, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { toTypedText } from "../../../../src/lib/mentionPicker.ts";
import {
  copiedText,
  isDeleted,
  messageMenu,
  replyCountLabel,
  streamRows,
  targetNotice,
} from "../../../../src/lib/messageModel.ts";
import { pinningOf } from "../../../../src/lib/pinsModel.ts";
import { type MessageJump, messageTargetOf } from "../../../../src/lib/searchModel.ts";
import type { Message } from "../../../../src/lib/wire.ts";
import { ChatStream } from "../../../../src/screens/ChatStream.tsx";
import { MessageActionSheet } from "../../../../src/screens/MessageActionSheet.tsx";
import { RemindMeSheet } from "../../../../src/screens/RemindMeSheet.tsx";
import { useAttachments } from "../../../../src/screens/useAttachments.ts";
import { useChatPlace } from "../../../../src/screens/useChatPlace.ts";
import { usePushFocus } from "../../../../src/screens/usePushFocus.ts";
import { useSavedItemsActions } from "../../../../src/state/AppSessionProvider.tsx";
import { useThreadChat } from "../../../../src/state/useChat.ts";
import type { ActionResult } from "../../../../src/state/workspaceController.ts";
import { useTheme } from "../../../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../../../src/theme/tokens.ts";
import { AppText } from "../../../../src/ui/AppText.tsx";
import { Banner } from "../../../../src/ui/Banner.tsx";
import { ChevronLeft } from "../../../../src/ui/icons.ts";
import { type ComposerEdit, MessageComposer } from "../../../../src/ui/MessageComposer.tsx";
import { MessageRow } from "../../../../src/ui/MessageRow.tsx";
import { RoundIconButton } from "../../../../src/ui/RoundIconButton.tsx";
import { useMinuteClock } from "../../../../src/ui/useMinuteClock.ts";
import { conversationKindOf } from "../../../../src/lib/analytics.ts";
import { mobileAnalytics } from "../../../../src/platform/analytics.ts";

/**
 * A thread: its parent (or the tombstone of one deleted), its replies, and
 * the reply box. `?messageId=&sequence=` (a search hit) opens it at that reply.
 */
export default function ThreadScreen() {
  const params = useLocalSearchParams<{
    channelId: string;
    parentMessageId: string;
    messageId?: string;
    sequence?: string;
  }>();
  const { channelId, parentMessageId } = params;
  const target = messageTargetOf(params.messageId, params.sequence);
  return (
    <ThreadChat
      key={`${channelId} ${parentMessageId} ${target?.messageId ?? ""}`}
      channelId={channelId}
      parentMessageId={parentMessageId}
      target={target}
    />
  );
}

function ThreadChat({
  channelId,
  parentMessageId,
  target,
}: {
  readonly channelId: string;
  readonly parentMessageId: string;
  readonly target: MessageJump | null;
}) {
  const router = useRouter();
  const { colors, radii, spacing } = useTheme();
  const { thread, actions } = useThreadChat(channelId, parentMessageId, target);
  const place = useChatPlace(channelId, thread);
  usePushFocus(channelId, parentMessageId);
  const { attachments, sendWith } = useAttachments(channelId, parentMessageId);
  const [selected, setSelected] = useState<Message | null>(null);
  const savedActions = useSavedItemsActions();
  const [reminding, setReminding] = useState<Message | null>(null);
  // Remind opens once the message's sheet has closed: iOS drops a sheet asked to open sooner.
  const afterAction = useRef<(() => void) | null>(null);
  const [editing, setEditing] = useState<ComposerEdit | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [targetDismissed, setTargetDismissed] = useState(false);
  const { row, isChannel, isMember, canPost, viewerId, namesOf, showLinkPreviews } = place;
  const notFound = targetDismissed ? null : targetNotice(thread.target);
  const { parent } = thread;

  useEffect(() => {
    if (thread.status === "closed") {
      router.back();
    }
  }, [thread.status, router]);

  const searchSlack = useCallback(
    (query: string) => {
      void actions.searchSlackPeople(query);
    },
    [actions],
  );

  const report = useCallback((result: Promise<ActionResult<unknown>>) => {
    void result.then((done) => setProblem(done.ok ? null : done.problem));
  }, []);

  const onLoadOlder = useCallback(() => {
    void actions.loadOlder();
  }, [actions]);

  const onToggleReaction = useCallback(
    (message: Message, emoji: string) => report(actions.toggleReaction(message.id, emoji)),
    [actions, report],
  );

  const onRetrySlack = useCallback(
    (message: Message) => report(actions.retrySlack(message.id)),
    [actions, report],
  );

  const onRetryUnsent = useCallback(
    (id: string) => {
      void actions.retryUnsent(id);
    },
    [actions],
  );

  const onDiscardUnsent = useCallback(
    (id: string) => {
      void actions.discardUnsent(id);
    },
    [actions],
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
  const rows = useMemo(
    () =>
      streamRows(thread.replies, thread.unsent, {
        viewerId,
        unreadAfterSequence: null,
        now,
      }),
    [thread.replies, thread.unsent, viewerId, now],
  );
  const menu =
    selected === null
      ? null
      : messageMenu(selected, {
          viewerId,
          role: place.role,
          isChannel,
          isMember,
          canPost,
          inMainList: false,
        });
  const placeName = row === undefined ? "" : row.kind === "channel" ? `#${row.title}` : row.title;
  const pinning = pinningOf({
    isMember,
    isArchived: place.isArchived,
    role: place.role,
    isChannel,
    channelName: place.channel?.name ?? null,
  });
  const toggleSaved = (message: Message) => {
    const saving = { channelId, messageId: message.id, wasSaved: message.isSaved === true };
    report(
      message.isSaved === true
        ? savedActions.unsaveMessage(saving)
        : savedActions.saveMessage(saving, null),
    );
  };
  const parentHeader = useMemo(
    () =>
      parent === null ? null : (
        <View style={{ paddingBottom: spacing.sm }}>
          <View
            style={[
              styles.parentCard,
              {
                backgroundColor: colors.surface,
                borderColor: colors.border,
                marginHorizontal: spacing.gutter,
                marginTop: spacing.sm,
                marginBottom: spacing.md,
              },
            ]}
          >
            {isDeleted(parent) ? (
              <View style={{ paddingVertical: spacing.md, paddingHorizontal: parentCardInset }}>
                <AppText color="secondary" style={styles.italic}>
                  The message that started this thread was deleted. Its replies are still here.
                </AppText>
              </View>
            ) : (
              <MessageRow
                message={parent}
                grouped={false}
                names={namesOf(parent)}
                now={now}
                canReact={canPost}
                showLinkPreviews={showLinkPreviews}
                onLongPress={setSelected}
                onToggleReaction={onToggleReaction}
                onRetrySlack={onRetrySlack}
                inset={parentCardInset}
              />
            )}
          </View>
          <View style={[styles.count, { paddingHorizontal: spacing.gutter, gap: spacing.md }]}>
            <View style={[styles.rule, { backgroundColor: colors.border }]} />
            <AppText variant="label" color="secondary" style={styles.upper}>
              {parent.thread === null
                ? "No replies yet"
                : replyCountLabel(parent.thread.replyCount)}
            </AppText>
            <View style={[styles.rule, { backgroundColor: colors.border }]} />
          </View>
        </View>
      ),
    [
      parent,
      colors.surface,
      colors.border,
      spacing.sm,
      spacing.md,
      spacing.gutter,
      namesOf,
      now,
      canPost,
      showLinkPreviews,
      onToggleReaction,
      onRetrySlack,
    ],
  );

  const goBack = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace(`/channel/${encodeURIComponent(channelId)}`);
    }
  };

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View
        style={[
          styles.header,
          { paddingHorizontal: spacing.gutter, gap: spacing.sm, borderBottomColor: colors.border },
        ]}
      >
        <View style={styles.side}>
          <RoundIconButton accessibilityLabel="Back" onPress={goBack}>
            <ChevronLeft size={20} color={colors.onSurface} strokeWidth={iconStroke.strong} />
          </RoundIconButton>
        </View>
        <View style={styles.headerCenter}>
          <AppText variant="headline" accessibilityRole="header" align="center">
            Thread
          </AppText>
          {placeName === "" ? null : (
            <AppText variant="caption" color="secondary" numberOfLines={1} align="center">
              {placeName}
            </AppText>
          )}
        </View>
        <View style={[styles.side, styles.end]}>
          {thread.status === "ready" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: thread.following }}
              onPress={() => report(actions.toggleFollow())}
              hitSlop={6}
              style={({ pressed }) => [
                styles.follow,
                {
                  borderColor: colors.border,
                  backgroundColor: pressed
                    ? colors.hover
                    : thread.following
                      ? colors.surface
                      : colors.surfaceMuted,
                },
              ]}
            >
              <AppText
                variant="footnote"
                color={thread.following ? "secondary" : "onSurface"}
                numberOfLines={1}
                maxFontSizeMultiplier={1.4}
                style={styles.followLabel}
              >
                {thread.following ? "Following" : "Follow"}
              </AppText>
            </Pressable>
          ) : null}
        </View>
      </View>

      <KeyboardAvoidingView behavior="padding" style={styles.fill}>
        <View style={{ paddingHorizontal: spacing.gutter, gap: spacing.sm }}>
          {thread.rescuedDraft === null ? null : (
            <View
              accessibilityRole="alert"
              style={{
                backgroundColor: colors.threadTint,
                borderRadius: radii.md,
                padding: spacing.md,
                gap: spacing.sm,
              }}
            >
              <AppText variant="footnote">
                This thread is gone, so your reply can't be sent. Here's what you wrote:
              </AppText>
              <AppText variant="footnote" color="secondary" selectable numberOfLines={6}>
                {thread.rescuedDraft}
              </AppText>
              <View style={[styles.actions, { gap: spacing.lg }]}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    void Clipboard.setStringAsync(thread.rescuedDraft ?? "").catch(() => undefined);
                  }}
                  hitSlop={8}
                >
                  <AppText variant="footnote" color="tertiaryInk" style={styles.bold}>
                    Copy
                  </AppText>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    void actions.dismissRescue();
                  }}
                  hitSlop={8}
                >
                  <AppText variant="footnote" color="secondary">
                    Dismiss
                  </AppText>
                </Pressable>
              </View>
            </View>
          )}
          {place.live === "offline" ? (
            <Banner
              tone="offline"
              message="You're offline. Replies you send wait until you're back."
            />
          ) : null}
          {thread.problem === null ? null : (
            <Banner
              tone="offline"
              message={thread.problem}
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
          {notFound === null || thread.status === "gone" ? null : (
            <Banner
              tone="info"
              message={notFound}
              actionLabel="Dismiss"
              onAction={() => setTargetDismissed(true)}
            />
          )}
        </View>

        {thread.status === "gone" ? (
          <View style={[styles.center, { padding: spacing.xl }]}>
            <AppText color="secondary" align="center">
              This thread isn't available any more.
            </AppText>
          </View>
        ) : (
          <ChatStream
            rows={rows}
            header={parentHeader}
            loadingOlder={thread.loadingOlder}
            namesOf={place.namesOf}
            unsentNames={place.unsentNames}
            connected={thread.connected}
            now={now}
            canReact={canPost}
            showLinkPreviews={place.showLinkPreviews}
            onLoadOlder={onLoadOlder}
            onLongPress={setSelected}
            onToggleReaction={onToggleReaction}
            onRetrySlack={onRetrySlack}
            onRetryUnsent={onRetryUnsent}
            onDiscardUnsent={onDiscardUnsent}
            focusKey={thread.target?.status === "found" ? thread.target.messageId : null}
          />
        )}

        {thread.status === "gone" ? null : place.isArchived ? (
          <View style={[styles.archived, { padding: spacing.lg, borderTopColor: colors.border }]}>
            <AppText color="secondary" align="center">
              {archivedChannelRefusal}
            </AppText>
          </View>
        ) : !canPost ? null : (
          <MessageComposer
            draft={thread.draft}
            placeholder="Reply"
            candidates={place.candidates}
            inChannel={isChannel}
            channelName={place.channel?.name ?? ""}
            peopleInChannel={place.peopleInChannel}
            alsoSendLabel={
              row?.kind === "channel"
                ? `Also send to #${row.title}`
                : "Also send to the conversation"
            }
            editing={editing}
            attachments={attachments}
            onChangeDraft={(text) => {
              void actions.saveDraft(text);
            }}
            onSend={(text, alsoInChannel) =>
              sendWith(async (files) => {
                const result = await actions.reply(text, alsoInChannel, files);
                if (result.ok) {
                  const conversationKind = conversationKindOf(row?.kind);
                  mobileAnalytics.track("message_sent", {
                    conversation_kind: conversationKind,
                    file_count: files.length,
                    in_thread: true,
                  });
                  mobileAnalytics.track("thread_replied", { conversation_kind: conversationKind });
                }
                return result;
              })
            }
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
        )}
      </KeyboardAvoidingView>

      <MessageActionSheet
        message={selected}
        menu={menu}
        copyText={selected === null ? "" : copiedText(selected.text, place.namesOf(selected))}
        onClose={() => setSelected(null)}
        onReact={(message, emoji) => report(actions.toggleReaction(message.id, emoji))}
        onEdit={startEdit}
        onDelete={(message) => report(actions.deleteMessage(message.id))}
        onToggleSaved={toggleSaved}
        onRemind={(message) => {
          afterAction.current = () => setReminding(message);
        }}
        pinning={pinning}
        onTogglePin={(message, pinned) => report(actions.setPinned(message.id, pinned))}
        onDismiss={() => {
          const next = afterAction.current;
          afterAction.current = null;
          next?.();
        }}
      />

      <RemindMeSheet
        visible={reminding !== null}
        {...(placeName === "" ? {} : { subtitle: `A message in ${placeName}` })}
        now={Date.now}
        onClose={() => setReminding(null)}
        onPick={(remindAt) => {
          if (reminding !== null) {
            report(
              savedActions.saveMessage(
                { channelId, messageId: reminding.id, wasSaved: reminding.isSaved === true },
                remindAt,
              ),
            );
          }
        }}
        {...(reminding !== null && reminding.isSaved !== true
          ? { onSaveWithout: () => toggleSaved(reminding) }
          : {})}
      />
    </SafeAreaView>
  );
}

/** The side padding of the parent's card, in place of the stream's gutter. */
const parentCardInset = 14;

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 56,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  // Fixed matching sides reserve room for the Following pill so long titles truncate cleanly.
  side: { width: 92, flexDirection: "row" },
  end: { justifyContent: "flex-end" },
  headerCenter: { flex: 1, minWidth: 0, alignItems: "center" },
  follow: {
    minHeight: 34,
    borderRadius: 17,
    paddingHorizontal: 14,
    borderWidth: 1,
    justifyContent: "center",
  },
  followLabel: { fontWeight: "500" },
  parentCard: { borderWidth: 1, borderRadius: 16, paddingBottom: 10, overflow: "hidden" },
  rule: { flex: 1, height: StyleSheet.hairlineWidth },
  upper: { textTransform: "uppercase" },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  italic: { fontStyle: "italic" },
  bold: { fontWeight: "600" },
  count: { flexDirection: "row", alignItems: "center" },
  actions: { flexDirection: "row" },
  archived: { borderTopWidth: StyleSheet.hairlineWidth },
});
