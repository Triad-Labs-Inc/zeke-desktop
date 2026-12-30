import * as Clipboard from "expo-clipboard";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { KeyboardAvoidingView, Platform, Pressable, StyleSheet, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { SelectionMenuView } from "../../modules/selection-menu/index.ts";
import { type CommentDraft, commentsButtonLabel } from "../lib/docCommentsModel.ts";
import {
  type DocImageInfo,
  type DocImageTile,
  docImageCopy,
  docImageQuoteOf,
} from "../lib/docMediaModel.ts";
import { docStatusLabels } from "../lib/docScreenModel.ts";
import { docPath, docTitleOf } from "../lib/docsListModel.ts";
import { sharePeopleOf } from "../lib/docShareModel.ts";
import { type DocImageSource, pickDocImage } from "../platform/docImagePicker.ts";
import { shareDownloadedFile } from "../platform/fileTransfer.ts";
import { openLink } from "../platform/openLink.ts";
import {
  useDocServices,
  useDocsListActions,
  useWorkspaceMembers,
} from "../state/AppSessionProvider.tsx";
import { createDocEditorLink, type DocEditorLink } from "../state/docEditorLink.ts";
import type { LinkPrompt } from "../lib/docFormattingModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { askForText, showActionMenu } from "../ui/actionMenu.ts";
import { AppText } from "../ui/AppText.tsx";
import { BackButton } from "../ui/BackButton.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Ellipsis, Eye, MessageSquare, WifiOff } from "../ui/icons.ts";
import { LocalImageViewerModal } from "../ui/ImageViewerModal.tsx";
import { DocAgentRunsStrip } from "./DocAgentRunsStrip.tsx";
import { DocCommentsSheet } from "./DocCommentsSheet.tsx";
import { DocGoneView } from "./DocGoneView.tsx";
import { DocHistorySheet } from "./DocHistorySheet.tsx";
import { DocImageSheet } from "./DocImageSheet.tsx";
import { DocKeyboardBar } from "./DocKeyboardBar.tsx";
import { DocNoticeStrip } from "./DocNoticeStrip.tsx";
import { type DocPageView, DocPageWebView } from "./DocPageWebView.tsx";
import { DocPresenceFaces } from "./DocPresenceFaces.tsx";
import { DocShareSheet } from "./DocShareSheet.tsx";
import { NewCommentSheet } from "./NewCommentSheet.tsx";

/**
 * A doc on the phone (Paper M2, M3, M10, M11, M20, M22): a header with
 * Back, a quiet pill for what the person may do or that they are offline,
 * the faces of whoever else is in the doc (none while offline), the
 * comments button with how many are open for who may comment, while not
 * typing (M2, M6, M11; never for a viewer, M10), Share for who may edit,
 * while online and not typing (M12), and `···` with Version history for
 * an editor, online and not typing (M17); under it the doc's notice (M22),
 * and the doc's editor in a WebView (`DocPageWebView.tsx`), inside the
 * selection menu's container (`modules/selection-menu`).
 *
 * The doc opens at once from the phone's copy (`docSyncController.ts`)
 * and its connection starts behind it; `docEditorLink.ts` carries the
 * doc between its sync and the page. The token never reaches the
 * WebView: it holds only the doc's bytes.
 *
 * The moment the person's access ends or the doc is deleted (M21), the
 * screen drops the doc entirely, WebView included, and shows only an
 * empty page with Back and the modal (`DocGoneView.tsx`).
 *
 * Images (Paper I3, I4): the keyboard bar's Image picks one from the
 * photo library, the camera or Files and uploads it, with a quiet notice
 * while it goes; a tapped image opens its sheet (`DocImageSheet.tsx`),
 * whose Fullscreen opens the large view from a file of the image and
 * whose Share opens the phone's share sheet with it.
 */

/** Action menu of where an image comes from: Photo Library, Take Photo, Choose File. */
const chooseImageSource = (title: string, onSource: (source: DocImageSource) => void) =>
  showActionMenu(title, [
    { label: "Photo Library", onPress: () => onSource("library") },
    { label: "Take Photo", onPress: () => onSource("camera") },
    { label: "Choose File", onPress: () => onSource("files") },
  ]);

/** The large view of an image: its file once written, or why it could not be. */
interface ViewerState {
  readonly image: DocImageInfo;
  readonly uri: string | null;
  readonly problem: string | null;
}

/** How often the meta line's "Edited …" is measured again. */
const minute = 60_000;

/** Prompt for the link under the selection: Apply, Remove (for a link), Cancel. */
const showLinkPrompt = (prompt: LinkPrompt, link: DocEditorLink) => {
  askForText({
    title: prompt.title,
    message: prompt.problem ?? "Paste or type a web address.",
    value: prompt.value,
    submitLabel: "Apply",
    keyboardType: "url",
    onCancel: link.closeLinkPrompt,
    ...(prompt.canRemove ? { destructive: { label: "Remove", onPress: link.removeLink } } : {}),
    onSubmit: link.applyLink,
  });
};

/**
 * A comment to show, from an Inbox item or a notification: a new object
 * for each tap, so a second tap on the same comment opens it again.
 */
export interface DocCommentFocus {
  readonly commentId: string;
  /** Tells taps apart (`PushRouter`'s tap id); none for the doc's first open. */
  readonly tap: string | undefined;
}

/**
 * The doc `docId` of the workspace the person is in; with `commentFocus`,
 * that comment's thread opens once the comments load, for someone who may
 * comment.
 */
export function DocEditorView({
  docId,
  commentFocus,
}: {
  readonly docId: string;
  readonly commentFocus?: DocCommentFocus | undefined;
}) {
  const docs = useDocServices();
  const router = useRouter();
  const docsList = useDocsListActions();
  const workspaceMembers = useWorkspaceMembers();
  const { colors, radii, scheme, spacing } = useTheme();
  const insets = useSafeAreaInsets();
  const [now, setNow] = useState(Date.now);
  // The WebView, read when a message is sent, and the link made once over it.
  const [{ setView, link }] = useState(() => {
    let view: DocPageView | null = null;
    return {
      setView: (next: DocPageView | null) => {
        view = next;
      },
      link: createDocEditorLink({
        docId,
        docs,
        // `react-native-webview`'s message to its page, not `window.postMessage`.
        // oxlint-disable-next-line unicorn/require-post-message-target-origin
        post: (text) => view?.postMessage(text),
        openLink,
        copyText: (text) => void Clipboard.setStringAsync(text).catch(() => undefined),
        theme: scheme,
        now,
      }),
    };
  });
  const {
    config,
    pill,
    notice,
    gone,
    rescue,
    history,
    editing,
    bodyFocused,
    pageKey,
    keyboardBar,
    toolbar,
    commentEnabled,
    canCommentSelection,
    pendingComment,
    pendingBlockComment,
    imageSheet,
    imageNotice,
    commentNotice,
    linkPrompt,
    others,
    share,
    place: linkPlace,
  } = useSyncExternalStore(link.subscribe, link.view);
  // The comment being written: on text, or on a whole image.
  const commentDraft = useMemo<CommentDraft | null>(
    () =>
      pendingComment !== null
        ? {
            key: `${String(pendingComment.from)}:${String(pendingComment.to)}:${pendingComment.text}`,
            quote: pendingComment.text,
            anchor: pendingComment.anchor,
            targetBlockId: null,
          }
        : pendingBlockComment !== null
          ? {
              key: `block:${pendingBlockComment.blockId}`,
              quote: pendingBlockComment.quote,
              anchor: null,
              targetBlockId: pendingBlockComment.blockId,
            }
          : null,
    [pendingComment, pendingBlockComment],
  );
  const commentsView = useSyncExternalStore(link.comments.subscribe, link.comments.view);
  const agentRunsView = useSyncExternalStore(link.agentRuns.subscribe, link.agentRuns.view);
  const historyView = useSyncExternalStore(link.history.subscribe, link.history.view);
  // The people `@` offers in a comment; the list changes rarely.
  const viewerId = docs.viewerId();
  const people = useMemo(
    () => sharePeopleOf(workspaceMembers, viewerId, now),
    [workspaceMembers, viewerId, now],
  );

  const othersNames = useMemo(() => others.map((person) => person.name), [others]);

  /** Picks an image from where the person chooses, then hands its bytes on, or says why not. */
  const pickImage = useCallback(
    (title: string, onPicked: (bytes: Uint8Array<ArrayBuffer>) => void) =>
      chooseImageSource(title, (source) => {
        void pickDocImage(source).then((picked) => {
          if (picked.kind === "picked") onPicked(picked.bytes);
          else if (picked.kind === "problem") link.imagePickProblem(picked.problem);
        });
      }),
    [link],
  );

  const [viewer, setViewer] = useState<ViewerState | null>(null);
  /** What the image sheet says (a Share that failed), for the image it was said about. */
  const [sheetNotice, setSheetNotice] = useState<{
    readonly blockId: string;
    readonly message: string;
  } | null>(null);
  // An image's sheet opens with nothing said: never what another image's (or an earlier) Share said.
  const sheetBlockId = imageSheet?.blockId ?? null;
  const [noticeSheet, setNoticeSheet] = useState(sheetBlockId);
  if (noticeSheet !== sheetBlockId) {
    setNoticeSheet(sheetBlockId);
    setSheetNotice(null);
  }
  /** What runs once the image sheet has finished closing: the comment sheet opens then. */
  const afterImageSheet = useRef<(() => void) | null>(null);

  const openViewer = useCallback(
    (image: DocImageInfo) => {
      setViewer({ image, uri: null, problem: null });
      void link.imageFile(image.imageId).then((uri) => {
        setViewer((current) =>
          current?.image.blockId !== image.blockId
            ? current
            : { image, uri, problem: uri === null ? docImageCopy.notLoaded : null },
        );
      });
    },
    [link],
  );

  const onImageTile = (tile: DocImageTile, image: DocImageInfo) => {
    setSheetNotice(null);
    switch (tile) {
      case "fullscreen":
        openViewer(image);
        return;
      case "comment":
        afterImageSheet.current = () => link.commentOnImage(image, docImageQuoteOf(image));
        link.closeImageSheet();
        return;
      case "share":
        void link.imageFile(image.imageId).then(async (uri) => {
          const shared = uri !== null && (await shareDownloadedFile(uri));
          if (!shared) {
            setSheetNotice({
              blockId: image.blockId,
              message: uri === null ? docImageCopy.notLoaded : docImageCopy.shareUnavailable,
            });
          }
        });
        return;
      case "replace":
        pickImage("Replace image", (bytes) => {
          void link.replaceImage(image.blockId, bytes);
        });
        return;
    }
  };

  // The comment an Inbox item or a notification asked for opens once per tap, when the comments load.
  useEffect(() => {
    if (commentFocus !== undefined) link.comments.focusComment(commentFocus.commentId);
  }, [link, commentFocus]);

  // The Share sheet closes once Share goes (offline, or the person may no longer edit),
  // and stays closed when it comes back.
  const [sharing, setSharing] = useState(false);
  const canShare = share !== null;
  const [couldShare, setCouldShare] = useState(canShare);
  if (couldShare !== canShare) {
    setCouldShare(canShare);
    if (!canShare) setSharing(false);
  }

  // Each prompt the link asks for shows once (a refused address asks again, with why).
  const shownPrompt = useRef<LinkPrompt | null>(null);
  useEffect(() => {
    if (linkPrompt === null || linkPrompt === shownPrompt.current) return;
    shownPrompt.current = linkPrompt;
    showLinkPrompt(linkPrompt, link);
  }, [link, linkPrompt]);

  // A copy saved from a gone doc opens in its place; Close goes back. Each once.
  useEffect(
    () =>
      link.subscribe(() => {
        const leave = link.takeLeave();
        if (leave === null) return;
        if (leave.kind === "back") {
          // A doc opened from a notification may have nothing under it.
          if (router.canGoBack()) {
            router.back();
          } else {
            router.replace("/docs");
          }
          return;
        }
        void docsList.refresh();
        if (leave.replace) {
          router.replace(docPath(leave.docId));
        } else {
          router.push(docPath(leave.docId));
        }
      }),
    [link, router, docsList],
  );

  // A version opened as a new doc (M18) opens; the doc on screen is left as it is.
  useEffect(
    () =>
      link.history.subscribe(() => {
        const opened = link.history.takeOpenedDoc();
        if (opened === null) return;
        router.push(docPath(opened.id));
      }),
    [link, router],
  );

  // The doc opens from the phone's copy at once; it closes, writing its copies, on leaving.
  useEffect(() => link.start(), [link]);

  useEffect(() => link.setLook(scheme, now), [link, scheme, now]);

  // "Edited 2m ago" stays true while the doc is open.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), minute);
    return () => clearInterval(timer);
  }, []);

  if (gone !== null) {
    // Nothing of the doc stays on screen: no page, title, text, comments, faces or Share (M21).
    return (
      <DocGoneView
        gone={gone}
        rescue={rescue}
        onSave={() => {
          void link.saveCopy();
        }}
        onClose={() => {
          void link.closeGone();
        }}
      />
    );
  }

  const openMore = () =>
    showActionMenu(docTitleOf(config.title), [
      { label: "Version history", onPress: link.history.openHistory },
    ]);

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { borderBottomColor: colors.border }]}>
        <View style={styles.back}>
          <BackButton />
        </View>
        <View style={styles.middle}>
          {pill === null ? null : (
            <View
              accessibilityRole="text"
              style={[
                styles.pill,
                {
                  backgroundColor: colors.surfaceMuted,
                },
              ]}
            >
              {pill === "offline" ? (
                <WifiOff size={14} color={colors.onSurface} strokeWidth={iconStroke.strong} />
              ) : pill === "view" ? (
                <Eye size={14} color={colors.secondary} strokeWidth={iconStroke.strong} />
              ) : (
                <MessageSquare size={14} color={colors.secondary} strokeWidth={iconStroke.strong} />
              )}
              <AppText
                variant="footnote"
                color={pill === "offline" ? "onSurface" : "secondary"}
                numberOfLines={1}
                style={pill === "offline" ? styles.pillStrong : styles.pillText}
              >
                {docStatusLabels[pill]}
              </AppText>
            </View>
          )}
        </View>
        <DocPresenceFaces others={others} />
        {commentsView.enabled && !editing ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={commentsButtonLabel(commentsView.openCount)}
            accessibilityHint="Shows the comments on this doc."
            hitSlop={4}
            onPress={link.comments.openSheet}
            style={[styles.headerAction, styles.comments]}
          >
            <MessageSquare size={20} color={colors.onSurface} strokeWidth={iconStroke.strong} />
            {commentsView.openCount === 0 ? null : (
              <AppText
                variant="footnote"
                numberOfLines={1}
                maxFontSizeMultiplier={1.4}
                style={styles.commentsCount}
              >
                {String(commentsView.openCount)}
              </AppText>
            )}
          </Pressable>
        ) : null}
        {canShare && !editing ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Share"
            accessibilityHint={
              share.isOwner
                ? "Choose who can open this doc, and its public link."
                : "Turn the public link on or off, or copy it."
            }
            hitSlop={4}
            onPress={() => setSharing(true)}
            style={styles.headerAction}
          >
            <AppText
              variant="body"
              numberOfLines={1}
              maxFontSizeMultiplier={1.4}
              style={styles.headerActionText}
            >
              Share
            </AppText>
          </Pressable>
        ) : null}
        {history && !editing ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="More"
            accessibilityHint="Version history of this doc."
            hitSlop={4}
            onPress={openMore}
            style={({ pressed }) => [
              styles.headerAction,
              styles.more,
              { opacity: pressed ? 0.55 : 1 },
            ]}
          >
            <Ellipsis size={22} color={colors.onSurface} strokeWidth={iconStroke.strong} />
          </Pressable>
        ) : null}
        {editing ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Done"
            hitSlop={8}
            onPress={link.blur}
            style={styles.headerAction}
          >
            <AppText variant="body" style={styles.headerActionText}>
              Done
            </AppText>
          </Pressable>
        ) : null}
      </View>
      {notice === null ? null : (
        <DocNoticeStrip
          notice={notice}
          saving={rescue.busy === "save"}
          onSaveCopy={() => {
            void link.saveCopy();
          }}
        />
      )}
      {editing || viewerId === null ? null : (
        <DocAgentRunsStrip
          view={agentRunsView}
          agentRuns={link.agentRuns}
          viewerId={viewerId}
          canUndo={config.mode === "edit"}
          now={now}
        />
      )}
      {rescue.problem === null || notice?.rescue !== true ? null : (
        <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm }}>
          <Banner tone="problem" message={rescue.problem} />
        </View>
      )}
      {commentNotice === null ? null : (
        <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm }}>
          <Banner
            tone="info"
            message={commentNotice}
            actionLabel="OK"
            onAction={link.dismissCommentNotice}
          />
        </View>
      )}
      {imageNotice === null ? null : (
        <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm }}>
          <Banner
            tone={imageNotice.busy ? "info" : "problem"}
            message={imageNotice.message}
            {...(imageNotice.busy
              ? {}
              : { actionLabel: "Dismiss", onAction: link.dismissImageNotice })}
          />
        </View>
      )}
      <KeyboardAvoidingView behavior="padding" style={styles.fill}>
        <SelectionMenuView
          style={styles.fill}
          // iOS's selection menu offers Comment next to Copy (Paper M4, M11); never to a viewer
          // (M10), nor while the title has the keyboard: its text cannot take a comment.
          commentEnabled={commentEnabled && !(editing && !bodyFocused)}
          onComment={link.requestComment}
        >
          <DocPageWebView
            // A new key after the OS ended the page's process: a new WebView loads
            // the inline page again (a `reload` would fetch its address instead).
            key={pageKey}
            viewRef={setView}
            onMessage={link.receive}
            onEnded={link.pageEnded}
            backgroundColor={colors.surfacePaper}
          />
        </SelectionMenuView>
        {keyboardBar ? (
          <DocKeyboardBar
            toolbar={toolbar}
            onCommand={link.command}
            onEditLink={link.editLink}
            onImage={() =>
              pickImage("Add an image", (bytes) => {
                void link.addImage(bytes);
              })
            }
            onComment={link.requestComment}
          />
        ) : Platform.OS === "android" &&
          commentEnabled &&
          !(editing && !bodyFocused) &&
          canCommentSelection ? (
          // On Android the native iOS SelectionMenu module is absent, so offer a
          // Comment bar whenever selectable body text can take a comment without
          // the editor keyboard bar open (for commenters and blurred editors).
          <View
            accessibilityRole="toolbar"
            accessibilityLabel="Selection actions"
            style={[
              styles.androidCommentBar,
              {
                backgroundColor: colors.surfacePaper,
                borderTopColor: colors.border,
                paddingBottom: insets.bottom,
              },
            ]}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Comment on selection"
              hitSlop={4}
              onPress={link.requestComment}
              style={({ pressed }) => [
                styles.androidCommentButton,
                {
                  borderRadius: radii.md,
                  backgroundColor: colors.action,
                  opacity: pressed ? 0.85 : 1,
                },
              ]}
            >
              <MessageSquare size={16} color={colors.onAction} strokeWidth={iconStroke.strong} />
              <AppText
                variant="footnote"
                numberOfLines={1}
                maxFontSizeMultiplier={1.3}
                style={[styles.androidCommentText, { color: colors.onAction }]}
              >
                Comment
              </AppText>
            </Pressable>
          </View>
        ) : null}
      </KeyboardAvoidingView>
      <NewCommentSheet
        // The text (or image) stays highlighted in the doc until the comment is sent or cancelled.
        draft={commentDraft}
        comments={link.comments}
        people={people}
        offline={commentsView.offline}
        onDone={link.clearPendingComment}
      />
      {commentDraft === null ? (
        <DocCommentsSheet comments={link.comments} view={commentsView} people={people} />
      ) : null}
      <DocImageSheet
        image={imageSheet}
        mode={config.mode}
        showComments={config.showComments}
        notice={sheetNotice?.blockId === sheetBlockId ? sheetNotice.message : null}
        onClose={link.closeImageSheet}
        onDismiss={() => {
          setViewer(null);
          setSheetNotice(null);
          const next = afterImageSheet.current;
          afterImageSheet.current = null;
          next?.();
        }}
        onTile={onImageTile}
        onUpdate={link.updateImage}
        onDelete={link.deleteImage}
      >
        <LocalImageViewerModal
          visible={viewer !== null}
          title={viewer === null ? "" : viewer.image.caption.trim() || "Image"}
          uri={viewer?.uri ?? null}
          problem={viewer?.problem ?? null}
          onRetry={() => {
            if (viewer !== null) openViewer(viewer.image);
          }}
          onClose={() => setViewer(null)}
        />
      </DocImageSheet>
      <DocShareSheet
        docId={docId}
        visible={sharing && canShare}
        onClose={() => setSharing(false)}
      />
      <DocHistorySheet
        docId={docId}
        media={docs.media}
        history={link.history}
        view={historyView}
        currentTitle={config.title}
        place={linkPlace}
        othersNames={othersNames}
        now={now}
        // The docs list reads the new doc in even if the history closed meanwhile.
        onCopied={() => {
          void docsList.refresh();
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  // Paper: a 44-point bar, 8 points in on the left and 4 on the right, a hairline under it.
  header: {
    height: 44,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 8,
    paddingRight: 4,
    borderBottomWidth: 1,
  },
  back: { width: 44, height: 44, justifyContent: "center", paddingLeft: 8 },
  // The pill gives way (its words end in "…") so the faces and Done always fit, at any text size.
  middle: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center" },
  pill: {
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 26,
    paddingHorizontal: 9,
    borderRadius: 999,
  },
  pillText: { flexShrink: 1, fontSize: 13, lineHeight: 16, fontWeight: "500" },
  pillStrong: { flexShrink: 1, fontSize: 13, lineHeight: 16, fontWeight: "600" },
  headerAction: { flexShrink: 0, height: 44, justifyContent: "center", paddingHorizontal: 8 },
  // Paper M2: the bubble, 4 points, then the open count.
  comments: { flexDirection: "row", alignItems: "center", gap: 4, minWidth: 44 },
  commentsCount: { fontSize: 14, lineHeight: 18, fontWeight: "600" },
  // Paper M2: a 44-point square for `···`.
  more: { width: 44, alignItems: "center", paddingHorizontal: 0 },
  headerActionText: { fontSize: 16, lineHeight: 22, fontWeight: "600" },
  androidCommentBar: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    borderTopWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 4,
  },
  androidCommentButton: {
    minHeight: 40,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  androidCommentText: { fontSize: 14, lineHeight: 18, fontWeight: "600" },
});
