import type { BoardCardNames } from "@zeke/board-editor/cardContents";
import { conversationTitleOf } from "@zeke/shared/conversationTitles";
import { useRouter } from "expo-router";
import { type CommentDraft, commentsButtonLabel } from "../lib/docCommentsModel.ts";
import { sharePeopleOf } from "../lib/docShareModel.ts";
import { docPath, docTitleOf } from "../lib/docsListModel.ts";
import { messageTargetPath } from "../lib/pushNotifications.ts";
import { searchPeopleOf } from "../lib/searchModel.ts";
import { boardHereLabel, boardPlaceLabel } from "../lib/docScreenModel.ts";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { reactNativeAppActivity } from "../platform/appActivity.ts";
import { type DocImageSource, pickDocImage } from "../platform/docImagePicker.ts";
import {
  useDocServices,
  useDocsList,
  useSpaces,
  useWorkspace,
} from "../state/AppSessionProvider.tsx";
import { type BoardScreenRequest, createDocBoardLink } from "../state/docBoardLink.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Banner } from "../ui/Banner.tsx";
import { CompactSheet } from "../ui/CompactSheet.tsx";
import {
  Camera,
  Ellipsis,
  FileText,
  ImageIcon,
  Maximize2,
  MessageSquare,
  Pencil,
  StickyNote,
} from "../ui/icons.ts";
import { RoundIconButton } from "../ui/RoundIconButton.tsx";
import { SheetActions } from "../ui/SheetActions.tsx";
import { useMinuteClock } from "../ui/useMinuteClock.ts";
import { BoardAddSheet } from "./BoardAddSheet.tsx";
import { DocAgentRunsStrip } from "./DocAgentRunsStrip.tsx";
import { DocCommentsSheet } from "./DocCommentsSheet.tsx";
import type { DocCommentFocus } from "./DocEditorView.tsx";
import { DocGoneView } from "./DocGoneView.tsx";
import { BoardPageWebView, type DocPageView } from "./DocPageWebView.tsx";
import { NewCommentSheet } from "./NewCommentSheet.tsx";
import { askToRename, StudioDocHeader, useOpenDocLink } from "./StudioDocChrome.tsx";

/**
 * A whiteboard on the phone: its header, and the board itself in a WebView
 * with its own tools (`editor-web/src/boardHost.tsx`), which reach down to
 * the screen's edges. Syncing, access, what cards show, the comments and
 * their words, and what is kept on the phone stay on this side
 * (`docBoardLink.ts`).
 */
export function BoardEditorView({
  docId,
  commentFocus,
}: {
  readonly docId: string;
  readonly commentFocus?: DocCommentFocus | undefined;
}) {
  const router = useRouter();
  const docs = useDocServices();
  const { spaces } = useSpaces().spaces;
  const { colors, scheme } = useTheme();
  const insets = useEdges();
  const { docsList, actions: docsListActions } = useDocsList();
  const [sheet, setSheet] = useState<"options" | "picture" | "card" | null>(null);
  /** What runs once the open sheet has closed: a prompt or a picker opens then. */
  const afterSheet = useRef<(() => void) | null>(null);
  // The WebView, read when a message is sent, and the link made once over it.
  const [{ setView, link, setAnswer }] = useState(() => {
    let page: DocPageView | null = null;
    let answer: (request: BoardScreenRequest) => void = () => undefined;
    return {
      setAnswer: (next: typeof answer) => {
        answer = next;
      },
      setView: (next: DocPageView | null) => {
        page = next;
      },
      link: createDocBoardLink({
        docId,
        docs,
        docsList: docsListActions,
        viewId: docId,
        onRequest: (request) => answer(request),
        // `react-native-webview`'s message to its page, not `window.postMessage`.
        // oxlint-disable-next-line unicorn/require-post-message-target-origin
        post: (text) => page?.postMessage(text),
        theme: scheme,
        insets,
      }),
    };
  });
  const view = useSyncExternalStore(link.subscribe, link.view);
  const commentsView = useSyncExternalStore(link.comments.subscribe, link.comments.view);
  const agentRunsView = useSyncExternalStore(link.agentRuns.subscribe, link.agentRuns.view);
  const viewerId = docs.viewerId();
  const now = useMinuteClock();
  // Closed for good, or it would open by itself once the person may edit again. iOS shows one
  // sheet at a time, so it makes way for a comment's too.
  const hasCommentSheet = view.commentDraft !== null || commentsView.sheetOpen;
  if (hasCommentSheet || (!view.canEdit && sheet !== "options")) {
    if (sheet !== null) setSheet(null);
  }
  const { names, people } = useBoardNames(viewerId, now);
  useOpenDocLink(link);
  useEffect(() => link.cards.setNames(names), [link, names]);
  useEffect(
    () =>
      setAnswer((request) => {
        if (request.kind !== "openCard") {
          setSheet(request.kind);
          return;
        }
        const { target, parentMessageId } = request;
        if (target.kind === "message") {
          const { channelId, messageId } = target;
          router.push(messageTargetPath({ channelId, messageId, parentMessageId }));
        } else router.push(docPath(target.docId));
      }),
    [setAnswer, router],
  );
  // The comment an Inbox item or a notification asked for opens once per tap.
  useEffect(() => {
    if (commentFocus !== undefined) link.comments.focusComment(commentFocus.commentId);
  }, [link, commentFocus]);
  const { commentDraft } = view;
  const draft = useMemo((): CommentDraft | null => {
    if (commentDraft === null) return null;
    const { key, place, quote } = commentDraft;
    return {
      key: String(key),
      quote,
      anchor: { kind: "board", ...("itemId" in place ? place : { point: place }) },
      targetBlockId: null,
    };
  }, [commentDraft]);
  useEffect(() => link.setLook(scheme, insets), [link, scheme, insets]);

  // The app goes away, perhaps with a finger on the board: its release will not be heard.
  useEffect(
    () =>
      reactNativeAppActivity.subscribe((activity) => {
        if (activity !== "active") link.command({ kind: "interrupt" });
        link.setVisible(activity !== "background");
      }),
    [link],
  );

  if (view.gone !== null) {
    return (
      <DocGoneView
        gone={view.gone}
        kind="whiteboard"
        rescue={view.rescue}
        onSave={() => {
          void link.saveCopy();
        }}
        onClose={() => {
          void link.closeGone();
        }}
      />
    );
  }

  const { title, status } = view;
  const rename = () => askToRename(link, title, "whiteboard");
  const fromSheet = (then: () => void) => {
    afterSheet.current = then;
    setSheet(null);
  };
  const runAfterSheet = () => {
    const next = afterSheet.current;
    afterSheet.current = null;
    next?.();
  };
  const addPicture = async (source: DocImageSource) => {
    const picked = await pickDocImage(source);
    if (picked.kind === "picked") await link.addPicture(picked.bytes);
    else if (picked.kind === "problem") link.picturePickProblem(picked.problem);
  };
  const pictureSource = (key: DocImageSource, label: string, Glyph: typeof Camera) => ({
    key,
    label,
    Glyph,
    onPress: () => fromSheet(() => void addPicture(key)),
  });
  const { pictureNotice } = view;
  const nextLook = status?.look === "sketchy" ? "clean" : "sketchy";

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { borderBottomColor: colors.border }]}>
        <StudioDocHeader
          title={title}
          subtitle={boardPlaceLabel(view.doc, spaces)}
          here={boardHereLabel(view.others)}
          link={link}
          {...(view.canEdit ? { onTitlePress: rename } : {})}
        >
          {commentsView.enabled ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={commentsButtonLabel(commentsView.openCount)}
              accessibilityHint="Shows the comments on this whiteboard."
              hitSlop={4}
              onPress={() => {
                link.command({ kind: "finishTyping" });
                link.comments.openSheet();
              }}
              style={({ pressed }) => [
                styles.comments,
                {
                  backgroundColor: pressed ? colors.hover : colors.surface,
                  borderColor: colors.border,
                },
              ]}
            >
              <MessageSquare size={16} color={colors.onSurface} strokeWidth={iconStroke.strong} />
              {commentsView.openCount === 0 ? null : (
                <AppText variant="footnote" maxFontSizeMultiplier={1.4} style={styles.count}>
                  {String(commentsView.openCount)}
                </AppText>
              )}
            </Pressable>
          ) : null}
          <RoundIconButton
            accessibilityLabel="Whiteboard options"
            accessibilityHint="Showing everything, renaming, and how it is drawn"
            onPress={() => {
              link.command({ kind: "finishTyping" });
              setSheet("options");
            }}
          >
            <Ellipsis size={18} color={colors.onSurface} strokeWidth={iconStroke.strong} />
          </RoundIconButton>
        </StudioDocHeader>
        {pictureNotice === null ? null : (
          <View style={styles.notice}>
            <Banner
              tone={pictureNotice.busy ? "info" : "problem"}
              message={pictureNotice.message}
              {...(pictureNotice.busy
                ? {}
                : view.canRetryPicture
                  ? {
                      actionLabel: "Try again",
                      onAction: link.retryPicture,
                      onDismiss: link.dismissPictureNotice,
                    }
                  : { actionLabel: "Dismiss", onAction: link.dismissPictureNotice })}
            />
          </View>
        )}
      </View>
      {viewerId === null ? null : (
        <DocAgentRunsStrip
          view={agentRunsView}
          agentRuns={link.agentRuns}
          viewerId={viewerId}
          canUndo={view.canEdit}
          now={now}
        />
      )}
      <KeyboardAvoidingView behavior="padding" style={styles.fill}>
        <BoardPageWebView
          // A new key after the OS ended the page's process: a new WebView loads the page again.
          key={view.pageKey}
          viewRef={setView}
          onMessage={link.receive}
          onEnded={link.pageEnded}
          backgroundColor={colors.surfacePaper}
        />
        {view.hasBoard && status !== null ? null : (
          <View
            style={[
              StyleSheet.absoluteFill,
              styles.center,
              { backgroundColor: colors.surfacePaper },
            ]}
          >
            <AppText color="secondary" align="center">
              {!view.hasBoard && view.pill === "offline"
                ? "This whiteboard isn't on your phone yet. It opens when you're back online."
                : "Opening whiteboard…"}
            </AppText>
          </View>
        )}
      </KeyboardAvoidingView>
      <CompactSheet
        visible={sheet === "options"}
        title={docTitleOf(title)}
        onClose={() => setSheet(null)}
        onDismiss={runAfterSheet}
      >
        <SheetActions
          actions={[
            {
              key: "everything",
              label: "Show everything",
              Glyph: Maximize2,
              onPress: () => fromSheet(() => link.command({ kind: "showEverything" })),
            },
            ...(status?.canEdit === true
              ? [
                  {
                    key: "look",
                    label: nextLook === "sketchy" ? "Draw it sketchy" : "Draw it clean",
                    Glyph: StickyNote,
                    onPress: () => fromSheet(() => link.command({ kind: "look", look: nextLook })),
                  },
                ]
              : []),
            ...(view.canEdit
              ? [
                  {
                    key: "rename",
                    label: "Rename whiteboard",
                    Glyph: Pencil,
                    onPress: () => fromSheet(rename),
                  },
                ]
              : []),
          ]}
        />
      </CompactSheet>
      <CompactSheet
        visible={sheet === "picture"}
        title="Add a picture"
        onClose={() => setSheet(null)}
        onDismiss={runAfterSheet}
      >
        <SheetActions
          actions={[
            pictureSource("library", "Photo library", ImageIcon),
            pictureSource("camera", "Camera", Camera),
            pictureSource("files", "Files", FileText),
          ]}
        />
      </CompactSheet>
      <BoardAddSheet
        visible={sheet === "card"}
        services={docs.boardCards}
        docs={docsList.docs}
        names={names}
        onClose={() => setSheet(null)}
        onPick={(target) => {
          setSheet(null);
          if (view.canEdit) link.command({ kind: "addCard", target });
        }}
      />
      {/* iOS shows one sheet at a time: a comment being written keeps its own. */}
      {view.commentDraft === null && (
        <DocCommentsSheet
          comments={link.comments}
          view={commentsView}
          people={people}
          places={view.commentLabels}
        />
      )}
      <NewCommentSheet
        draft={draft}
        comments={link.comments}
        people={people}
        offline={commentsView.offline}
        onDone={link.endComment}
        label={commentDraft?.label}
        unsent={link.unsentComment()}
        onKeep={link.keepComment}
        onSent={link.commentSent}
      />
    </SafeAreaView>
  );
}

/** The names the board's cards and comments need, as the phone has them. */
const useBoardNames = (viewerId: string | null, now: number) => {
  const { workspace } = useWorkspace();
  const { members, conversations, hiddenConversations } = workspace;
  const names = useMemo((): BoardCardNames => {
    const all = [...conversations, ...hiddenConversations];
    const byId = new Map(searchPeopleOf(members, all).map(({ userId, name }) => [userId, name]));
    const titles = new Map(all.map((each) => [each.id, conversationTitleOf(each, viewerId ?? "")]));
    return {
      personOf: (userId) => byId.get(userId),
      conversationOf: (channelId) => titles.get(channelId),
    };
  }, [members, conversations, hiddenConversations, viewerId]);
  const people = useMemo(() => sharePeopleOf(members, viewerId, now), [members, viewerId, now]);
  return { names, people };
};

/** What the phone's corners and home bar take of the board: nothing at the bottom while the keyboard is there. */
const useEdges = () => {
  const { bottom, left, right } = useSafeAreaInsets();
  const [hasKeyboard, setHasKeyboard] = useState(() => Keyboard.isVisible());
  useEffect(() => {
    // Android tells only of a keyboard that is there already.
    const isIos = Platform.OS === "ios";
    const shown = Keyboard.addListener(isIos ? "keyboardWillShow" : "keyboardDidShow", () =>
      setHasKeyboard(true),
    );
    const hidden = Keyboard.addListener(isIos ? "keyboardWillHide" : "keyboardDidHide", () =>
      setHasKeyboard(false),
    );
    return () => {
      shown.remove();
      hidden.remove();
    };
  }, []);
  return useMemo(
    () => ({ bottom: hasKeyboard ? 0 : bottom, left, right }),
    [hasKeyboard, bottom, left, right],
  );
};

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { borderBottomWidth: StyleSheet.hairlineWidth },
  notice: { paddingHorizontal: 16, paddingBottom: 8 },
  comments: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    minWidth: 40,
    height: 40,
    paddingHorizontal: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 20,
  },
  count: { fontWeight: "600" },
  center: { alignItems: "center", justifyContent: "center", padding: 32 },
});
