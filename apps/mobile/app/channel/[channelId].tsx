import { archivedChannelRefusal } from "@zeke/shared/workspacePermissions";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Pressable, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { conversationDocsOf, docsTabPlaceOf } from "../../src/lib/docsListModel.ts";
import { toTypedText } from "../../src/lib/mentionPicker.ts";
import { copiedText, messageMenu, streamRows, targetNotice } from "../../src/lib/messageModel.ts";
import { channelNotifyShortLabels } from "../../src/lib/notificationSettingsModel.ts";
import { pinnedBarLabel, pinningOf } from "../../src/lib/pinsModel.ts";
import { messageJumpPath, messageTargetOf } from "../../src/lib/searchModel.ts";
import { mergeSharedDraft } from "../../src/lib/shareModel.ts";
import {
  channelAccessibilityName,
  dmSlackSyncCaption,
  historyTitle,
} from "../../src/lib/slackModel.ts";
import type { Message, PinnedMessageItem } from "../../src/lib/wire.ts";
import { ChannelNotifySheet } from "../../src/screens/ChannelNotifySheet.tsx";
import { ChatStream } from "../../src/screens/ChatStream.tsx";
import {
  type ConversationTab,
  ConversationDocsTab,
  ConversationTabs,
} from "../../src/screens/ConversationDocsTab.tsx";
import { DmSlackSyncPill } from "../../src/screens/DmSlackSyncPill.tsx";
import { MessageActionSheet } from "../../src/screens/MessageActionSheet.tsx";
import { PinnedMessagesSheet } from "../../src/screens/PinnedMessagesSheet.tsx";
import { RemindMeSheet } from "../../src/screens/RemindMeSheet.tsx";
import { useAttachments } from "../../src/screens/useAttachments.ts";
import { useChatPlace } from "../../src/screens/useChatPlace.ts";
import { usePushFocus } from "../../src/screens/usePushFocus.ts";
import {
  useAppSession,
  useDocsList,
  useSavedItemsActions,
  useSlackActions,
  useWorkspace,
} from "../../src/state/AppSessionProvider.tsx";
import { useShareState } from "../../src/state/ShareIntentProvider.tsx";
import { useChannelChat } from "../../src/state/useChat.ts";
import { conversationKindOf } from "../../src/lib/analytics.ts";
import { mobileAnalytics } from "../../src/platform/analytics.ts";
import type { ActionResult } from "../../src/state/workspaceController.ts";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../src/theme/tokens.ts";
import { AppText } from "../../src/ui/AppText.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { Button } from "../../src/ui/Button.tsx";
import { CompactSheet } from "../../src/ui/CompactSheet.tsx";
import { Divider } from "../../src/ui/Divider.tsx";
import {
  Bell,
  BellOff,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  type Icon,
  Info,
  Pin,
  Search as SearchIcon,
  Star,
} from "../../src/ui/icons.ts";
import { QuietLabel } from "../../src/ui/Marks.tsx";
import { SlackMark } from "../../src/ui/SlackMark.tsx";
import {
  type ComposerEdit,
  type ComposerPrefill,
  MessageComposer,
} from "../../src/ui/MessageComposer.tsx";
import { RoundIconButton } from "../../src/ui/RoundIconButton.tsx";
import { useMinuteClock } from "../../src/ui/useMinuteClock.ts";

/**
 * A channel or conversation: its messages, and the box to write in it,
 * with a Docs tab once a doc is shared there (always in the notes).
 * `?messageId=` (a search hit, a push) opens it at that message, on
 * Messages: the screen is made again for each one.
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
  const { session } = useAppSession();
  const { workspace, actions: workspaceActions } = useWorkspace();
  const { share, actions: shareActions } = useShareState();
  const slackActions = useSlackActions();
  const [choosingNotify, setChoosingNotify] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  // What a choice in the options menu does once the menu has closed: iOS
  // drops a sheet asked to open while another is still closing.
  const afterMenu = useRef<(() => void) | null>(null);
  const { attachments, sendWith, attachPicked } = useAttachments(channelId, null);
  const notify = workspace.notify.get(channelId) ?? "usual";
  const [selected, setSelected] = useState<Message | null>(null);
  const savedActions = useSavedItemsActions();
  const [pinsOpen, setPinsOpen] = useState(false);
  const [jumpNonce, setJumpNonce] = useState(0);
  // Deferred pin-jump action run once PinnedMessagesSheet finishes dismissing
  // on iOS so navigation/seeking never races with the closing modal.
  const afterPins = useRef<(() => void) | null>(null);
  const [reminding, setReminding] = useState<Message | null>(null);
  // What a choice in the message's sheet opens once that sheet has closed:
  // iOS drops a sheet asked to open while another is still closing.
  const afterAction = useRef<(() => void) | null>(null);
  const [editing, setEditing] = useState<ComposerEdit | null>(null);
  const [sharePrefill, setSharePrefill] = useState<ComposerPrefill | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [targetDismissed, setTargetDismissed] = useState(false);
  const { row, isChannel, isMember, canPost, viewerId } = place;
  const notFound = targetDismissed ? null : targetNotice(chat.target);
  const { docsList, actions: docsActions } = useDocsList();
  const [pickedTab, setPickedTab] = useState<ConversationTab>("messages");
  const docsTabPlace = useMemo(
    () =>
      place.conversation !== undefined
        ? docsTabPlaceOf({ kind: "conversation", conversation: place.conversation }, viewerId)
        : place.channel !== undefined
          ? docsTabPlaceOf({ kind: "channel", channel: place.channel }, viewerId)
          : null,
    [place.conversation, place.channel, viewerId],
  );
  const conversationDocs = useMemo(
    () => conversationDocsOf(docsTabPlace, docsList.docs, viewerId),
    [docsTabPlace, docsList.docs, viewerId],
  );
  // The tab goes with the place's last shared doc, so Messages shows again.
  const tab: ConversationTab = conversationDocs === null ? "messages" : pickedTab;
  // And stays on Messages: a doc shared here later never swaps the screen to Docs.
  // Set while rendering, as React advises for state that follows a prop.
  if (conversationDocs === null && pickedTab !== "messages") {
    setPickedTab("messages");
  }
  // Behind the Docs tab the messages are hidden: they are not read, and their pushes show.
  const viewingMessages = tab === "messages";
  usePushFocus(channelId, null, viewingMessages);
  useEffect(() => {
    actions.setMessagesVisible(viewingMessages);
  }, [actions, viewingMessages]);

  useEffect(() => {
    if (chat.status === "closed") {
      router.back();
    }
  }, [chat.status, router]);

  // Apply an incoming share handed off from `/share` once the channel's draft
  // and place metadata are ready so existing drafts are preserved and uploads
  // begin immediately inside the open composer.
  const accountId = session.account?.id ?? null;
  const workspaceId = workspace.workspaceId;
  const placeKnown =
    place.channel !== undefined || place.conversation !== undefined || chat.status === "gone";
  useEffect(() => {
    const handoff = share.handoff;
    if (
      handoff === null ||
      accountId === null ||
      workspaceId === null ||
      handoff.accountId !== accountId ||
      handoff.workspaceId !== workspaceId ||
      handoff.channelId !== channelId ||
      !placeKnown
    ) {
      return;
    }
    const target = { accountId, workspaceId, channelId };
    if (chat.status === "gone" || !canPost) {
      if (shareActions.discardForChannel(target)) {
        void Promise.resolve().then(() => setProblem("You can't post in this conversation."));
      }
      return;
    }
    if (chat.draft === null) {
      return;
    }
    const consumed = shareActions.consumeForChannel(target);
    if (consumed === null) {
      return;
    }
    const merged = consumed.text === "" ? null : mergeSharedDraft(chat.draft, consumed.text);
    const apply = async () => {
      const uploadTask =
        consumed.files.length > 0 ? attachPicked(consumed.files) : Promise.resolve();
      if (merged !== null) {
        await actions.saveDraft(merged);
      }
      setPickedTab("messages");
      setEditing(null);
      if (merged !== null) {
        setSharePrefill({ key: consumed.id, text: merged });
      }
      await uploadTask;
    };
    void apply();
  }, [
    share.handoff,
    accountId,
    workspaceId,
    channelId,
    placeKnown,
    chat.status,
    chat.draft,
    canPost,
    shareActions,
    actions,
    attachPicked,
  ]);

  const searchSlack = useCallback(
    (query: string) => {
      void actions.searchSlackPeople(query);
    },
    [actions],
  );

  const clearAppliedPrefill = useCallback((key: number) => {
    setSharePrefill((current) => (current?.key === key ? null : current));
  }, []);

  const report = useCallback((result: Promise<ActionResult<unknown>>) => {
    void result.then((done) => setProblem(done.ok ? null : done.problem));
  }, []);

  const openThread = useCallback(
    (message: Message) =>
      router.push(
        `/channel/${encodeURIComponent(channelId)}/thread/${encodeURIComponent(message.id)}`,
      ),
    [router, channelId],
  );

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
      streamRows(chat.messages, chat.unsent, {
        viewerId,
        unreadAfterSequence: chat.unreadAfterSequence,
        now,
      }),
    [chat.messages, chat.unsent, viewerId, chat.unreadAfterSequence, now],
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
          inMainList: true,
        });
  const archived = place.isArchived;
  const pinning = pinningOf({
    isMember,
    isArchived: archived,
    role: place.role,
    isChannel,
    channelName: place.channel?.name ?? null,
  });
  const pinnedCount = place.channel?.pinnedCount ?? place.conversation?.pinnedCount;
  const pinnedBar = pinnedBarLabel(pinnedCount);

  const toggleSaved = (message: Message) => {
    const target = { channelId, messageId: message.id, wasSaved: message.isSaved === true };
    report(
      message.isSaved === true
        ? savedActions.unsaveMessage(target)
        : savedActions.saveMessage(target, null),
    );
  };

  const jumpToPin = (item: PinnedMessageItem) => {
    if (item.parentMessageId !== null) {
      router.push(
        messageJumpPath({
          channelId: item.channelId,
          messageId: item.id,
          parentMessageId: item.parentMessageId,
          sequence: item.sequence,
        }),
      );
    } else {
      setPickedTab("messages");
      setJumpNonce((n) => n + 1);
      actions.seekToMessage(item.id);
    }
  };
  const canJoin =
    !isMember && !archived && place.channel !== undefined && place.channel.visibility === "public";

  const dmSlack = place.conversation?.slack ?? null;
  const dmCanStop = dmSlack?.canStop === true;
  const dmSlackStopped = place.conversation?.slackStopped === true;
  const dmOutbound = dmSlack?.outbound !== false;
  const dmCaption = dmSlackSyncCaption({
    synced: dmSlack !== null,
    outbound: dmOutbound,
    stopped: dmSlackStopped,
  });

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

  const placeName = row === undefined ? "" : row.kind === "channel" ? `#${row.title}` : row.title;

  const goBack = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/home");
    }
  };
  const openDetails = () => router.push(`/channel/${encodeURIComponent(channelId)}/details`);
  const openSearch = () =>
    router.push(
      `/search?${new URLSearchParams({ channelId, channelLabel: placeName }).toString()}`,
    );
  const openMenu = () => {
    afterMenu.current = null;
    setMenuOpen(true);
  };
  const closeMenuThen = (next: (() => void) | null) => {
    afterMenu.current = next;
    setMenuOpen(false);
  };
  const onMenuDismissed = () => {
    const next = afterMenu.current;
    afterMenu.current = null;
    next?.();
  };

  const headerTitle =
    row === undefined ? null : (
      <>
        <View style={[styles.titleRow, { gap: spacing.xs }]}>
          <AppText variant="headline" numberOfLines={1} style={styles.shrink}>
            {placeName}
          </AppText>
          {row.kind !== "channel" ? (
            <DmSlackSyncPill
              synced={row.slack}
              outbound={dmOutbound}
              canStop={dmCanStop}
              stopped={dmSlackStopped}
              onStop={() => slackActions.stopChannelDmSync(channelId)}
              onResume={() => slackActions.resumeChannelDmSync(channelId)}
              onDone={(done) => {
                if (done.ok) {
                  setProblem(null);
                  void workspaceActions.refresh();
                } else {
                  setProblem(done.problem);
                }
              }}
            />
          ) : row.slack ? (
            <SlackMark size={14} accessibilityLabel="Synced with Slack" />
          ) : null}
          {row.external ? (
            <QuietLabel
              label="EXT"
              accessibilityLabel="Shared with another company"
              tone="external"
            />
          ) : null}
          {row.kind === "channel" ? (
            <ChevronDown size={13} color={colors.secondary} strokeWidth={iconStroke.smallChevron} />
          ) : null}
        </View>
        {headerCaption === null ? null : (
          <AppText variant="caption" color="secondary" numberOfLines={1} align="center">
            {headerCaption}
          </AppText>
        )}
      </>
    );

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View
        style={[
          styles.header,
          { paddingHorizontal: spacing.gutter, gap: spacing.sm, borderBottomColor: colors.border },
          // The tab bar under it draws the line.
          conversationDocs === null ? null : styles.headerOverTabs,
        ]}
      >
        <View style={styles.side}>
          <RoundIconButton accessibilityLabel="Back" onPress={goBack}>
            <ChevronLeft size={20} color={colors.onSurface} strokeWidth={iconStroke.strong} />
          </RoundIconButton>
        </View>
        {row === undefined ? null : row.kind === "channel" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={detailsLabel ?? undefined}
            accessibilityHint="Opens channel details"
            onPress={openDetails}
            style={styles.headerCenter}
          >
            {headerTitle}
          </Pressable>
        ) : (
          <View style={styles.headerCenter}>{headerTitle}</View>
        )}
        <View style={[styles.side, styles.end, { gap: spacing.sm }]}>
          {row === undefined ? null : (
            <RoundIconButton accessibilityLabel={`Search in ${placeName}`} onPress={openSearch}>
              <SearchIcon size={18} color={colors.onSurface} strokeWidth={iconStroke.regular} />
            </RoundIconButton>
          )}
          {row !== undefined && isMember ? (
            <View>
              <RoundIconButton
                accessibilityLabel={`${row.kind === "channel" ? "Channel options" : "Conversation options"}${row.muted ? ", notifications muted" : ""}`}
                onPress={openMenu}
              >
                <Ellipsis size={20} color={colors.onSurface} strokeWidth={iconStroke.regular} />
              </RoundIconButton>
              {row.muted ? (
                <View
                  pointerEvents="none"
                  style={[
                    styles.mutedBadge,
                    { backgroundColor: colors.surface, borderColor: colors.border },
                  ]}
                >
                  <BellOff size={9} color={colors.tertiary} strokeWidth={iconStroke.strong} />
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      </View>

      {pinnedBar === null ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${pinnedBar} messages`}
          accessibilityHint="Opens the pinned messages"
          onPress={() => setPinsOpen(true)}
          style={({ pressed }) => [
            styles.pinnedBar,
            {
              paddingHorizontal: spacing.gutter,
              gap: spacing.sm,
              borderBottomColor: colors.border,
              backgroundColor: pressed ? colors.hover : colors.threadTint,
            },
          ]}
        >
          <Pin size={14} color={colors.secondary} strokeWidth={iconStroke.regular} />
          <AppText variant="footnote" color="secondary" style={styles.fill}>
            {pinnedBar}
          </AppText>
          <ChevronRight size={14} color={colors.secondary} strokeWidth={iconStroke.chevron} />
        </Pressable>
      )}

      {conversationDocs === null ? null : (
        <ConversationTabs tab={tab} count={conversationDocs.count} onSelect={setPickedTab} />
      )}

      {conversationDocs !== null && tab === "docs" ? (
        <ConversationDocsTab
          docs={conversationDocs}
          loading={docsList.status !== "ready"}
          online={place.live !== "offline"}
          notices={
            place.live !== "reconnecting" &&
            place.live !== "offline" &&
            docsList.problem === null ? undefined : (
              <>
                {place.live === "reconnecting" ? (
                  <Banner tone="offline" message="Reconnecting…" />
                ) : null}
                {place.live === "offline" ? (
                  <Banner
                    tone="offline"
                    message="You're offline. Docs show as they were when you were last online."
                  />
                ) : null}
                {docsList.problem === null ? null : (
                  <Banner
                    tone="offline"
                    message={docsList.problem}
                    actionLabel="Try again"
                    onAction={() => {
                      void docsActions.refresh();
                    }}
                  />
                )}
              </>
            )
          }
        />
      ) : (
        <KeyboardAvoidingView behavior="padding" style={styles.fill}>
          <View style={{ paddingHorizontal: spacing.gutter, gap: spacing.sm }}>
            {place.live === "reconnecting" ? (
              <Banner tone="offline" message="Reconnecting…" />
            ) : null}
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
              onLoadOlder={onLoadOlder}
              onLongPress={setSelected}
              onOpenThread={openThread}
              onToggleReaction={onToggleReaction}
              onRetrySlack={onRetrySlack}
              onRetryUnsent={onRetryUnsent}
              onDiscardUnsent={onDiscardUnsent}
              focusKey={chat.target?.status === "found" ? chat.target.messageId : null}
              focusNonce={jumpNonce}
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
            <>
              {dmCaption === null ? null : (
                <View style={{ paddingHorizontal: spacing.gutter, paddingTop: spacing.xs }}>
                  <AppText variant="caption" color="secondary">
                    {dmCaption}
                  </AppText>
                </View>
              )}
              <MessageComposer
                draft={chat.draft}
                prefill={sharePrefill}
                onPrefillApplied={clearAppliedPrefill}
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
                onSend={(text) =>
                  sendWith(async (files) => {
                    const result = await actions.send(text, files);
                    if (result.ok) {
                      mobileAnalytics.track("message_sent", {
                        conversation_kind: conversationKindOf(row?.kind),
                        file_count: files.length,
                        in_thread: false,
                      });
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
            </>
          ) : null}
        </KeyboardAvoidingView>
      )}

      <CompactSheet
        visible={menuOpen && row !== undefined}
        title={placeName}
        onClose={() => closeMenuThen(null)}
        onDismiss={onMenuDismissed}
      >
        {row === undefined ? null : (
          <View style={[styles.menu, { borderColor: colors.border }]}>
            <MenuRow
              Glyph={row.muted ? BellOff : Bell}
              label="Notifications"
              value={channelNotifyShortLabels[notify]}
              onPress={() => closeMenuThen(() => setChoosingNotify(true))}
            />
            <Divider inset={52} />
            <MenuRow
              Glyph={Star}
              label={row.isFavorite ? "Remove from Favorites" : "Add to Favorites"}
              starred={row.isFavorite}
              onPress={() => {
                closeMenuThen(null);
                report(place.toggleFavorite(row.id));
              }}
            />
            {row.kind === "channel" ? (
              <>
                <Divider inset={52} />
                <MenuRow
                  Glyph={Info}
                  label="Channel details"
                  onPress={() => closeMenuThen(openDetails)}
                />
              </>
            ) : null}
          </View>
        )}
      </CompactSheet>

      <ChannelNotifySheet
        visible={choosingNotify}
        placeName={placeName}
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
                {
                  channelId,
                  messageId: reminding.id,
                  wasSaved: reminding.isSaved === true,
                },
                remindAt,
              ),
            );
          }
        }}
        {...(reminding !== null && reminding.isSaved !== true
          ? { onSaveWithout: () => toggleSaved(reminding) }
          : {})}
      />

      <PinnedMessagesSheet
        visible={pinsOpen}
        channelId={channelId}
        placeName={placeName}
        canUnpin={pinning.canUnpin}
        now={now}
        nameOf={(userId) => place.known.get(userId)?.name}
        onClose={() => setPinsOpen(false)}
        onDismiss={() => {
          const next = afterPins.current;
          afterPins.current = null;
          next?.();
        }}
        onJump={(item) => {
          afterPins.current = () => jumpToPin(item);
          setPinsOpen(false);
        }}
        onUnpin={async (item) => {
          const done = await actions.setPinned(item.id, false);
          return done.ok ? { ok: true, value: done.value.pinnedCount } : done;
        }}
        onToggleSaved={(item) => {
          const target = { channelId, messageId: item.id, wasSaved: item.isSaved };
          return item.isSaved
            ? savedActions.unsaveMessage(target)
            : savedActions
                .saveMessage(target, null)
                .then((done) => (done.ok ? { ok: true as const, value: undefined } : done));
        }}
      />
    </SafeAreaView>
  );
}

/** A row of the header's options: its icon, its words, and what it is set to now. */
function MenuRow({
  Glyph,
  label,
  value,
  starred = false,
  onPress,
}: {
  readonly Glyph: Icon;
  readonly label: string;
  readonly value?: string;
  readonly starred?: boolean;
  readonly onPress: () => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={value === undefined ? label : `${label}, ${value}`}
      onPress={onPress}
      style={({ pressed }) => [
        styles.menuRow,
        {
          paddingHorizontal: spacing.lg,
          gap: spacing.md,
          backgroundColor: pressed ? colors.hover : "transparent",
        },
      ]}
    >
      <Glyph
        size={20}
        color={starred ? colors.tertiary : colors.secondary}
        fill={starred ? colors.tertiary : "none"}
        strokeWidth={iconStroke.regular}
      />
      <AppText style={styles.fill} numberOfLines={1}>
        {label}
      </AppText>
      {value === undefined ? null : (
        <>
          <AppText variant="footnote" color="secondary" numberOfLines={1}>
            {value}
          </AppText>
          <ChevronRight size={16} color={colors.secondary} strokeWidth={iconStroke.chevron} />
        </>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 56,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerOverTabs: { borderBottomWidth: 0 },
  // Equal sides keep the title centred whatever stands on each.
  side: { flex: 1, minWidth: 38, flexDirection: "row" },
  end: { justifyContent: "flex-end" },
  headerCenter: { flexShrink: 1, alignItems: "center", paddingVertical: 4 },
  titleRow: { flexDirection: "row", alignItems: "center", maxWidth: "100%" },
  mutedBadge: {
    position: "absolute",
    right: -2,
    bottom: -2,
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  menu: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  menuRow: { flexDirection: "row", alignItems: "center", minHeight: 50 },
  pinnedBar: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 36,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  shrink: { flexShrink: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  join: { borderTopWidth: StyleSheet.hairlineWidth },
});
