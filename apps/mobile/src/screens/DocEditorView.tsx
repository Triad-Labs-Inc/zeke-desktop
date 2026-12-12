import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Alert, KeyboardAvoidingView, Pressable, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent, type WebViewNavigation } from "react-native-webview";
import editorHtml from "virtual:doc-editor-html";
import { SelectionMenuView } from "../../modules/selection-menu/index.ts";
import { commentsButtonLabel } from "../lib/docCommentsModel.ts";
import { docStatusLabels } from "../lib/docScreenModel.ts";
import { sharePeopleOf } from "../lib/docShareModel.ts";
import { openLink } from "../platform/openLink.ts";
import { useDocServices, useWorkspace } from "../state/AppSessionProvider.tsx";
import { createDocEditorLink, type DocEditorLink } from "../state/docEditorLink.ts";
import type { LinkPrompt } from "../lib/docFormattingModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { BackButton } from "../ui/BackButton.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Eye, MessageSquare, WifiOff } from "../ui/icons.ts";
import { DocCommentsSheet } from "./DocCommentsSheet.tsx";
import { DocKeyboardBar } from "./DocKeyboardBar.tsx";
import { DocPresenceFaces } from "./DocPresenceFaces.tsx";
import { DocShareSheet } from "./DocShareSheet.tsx";
import { NewCommentSheet } from "./NewCommentSheet.tsx";

/**
 * A doc on the phone (Paper M2, M3, M10, M11, M20): a header with Back, a
 * quiet pill for what the person may do or that they are offline, the
 * faces of whoever else is in the doc (none while offline), the comments
 * button with how many are open for who may comment, while not typing
 * (M2, M6, M11; never for a viewer, M10), and Share for who may edit,
 * while online and not typing (M12), and
 * the doc's editor in a WebView (`editor-web/`), inside the selection
 * menu's container (`modules/selection-menu`).
 *
 * The doc opens at once from the phone's copy (`docSyncController.ts`)
 * and its connection starts behind it; `docEditorLink.ts` carries the
 * doc between its sync and the page. The token never reaches the
 * WebView: it holds only the doc's bytes. The WebView loads nothing from
 * the network and never navigates; a tapped link opens through `openLink`.
 */

// `react-native-webview` declares `WebView<P = undefined>`, whose props
// `WebViewProps & undefined` are `never`: name its extra props as none.
const PageWebView = WebView<object>;

/**
 * The page's address. An `https:` one makes it a secure context, which
 * the editor needs (`crypto.randomUUID` names each new block); the host is
 * a reserved `.invalid` name, nothing is fetched from it, and the page's
 * Content-Security-Policy refuses every request anyway.
 */
const pageUrl = "https://doc-editor.zeke.invalid/";

/**
 * Every navigation reaches `isPageLoad`: `react-native-webview` hands one
 * outside `originWhitelist` to iOS to open, unasked. Only the page itself
 * loads; nothing else is loaded or opened (a tapped link comes through
 * the bridge as `openLink`).
 */
const everyOrigin = ["*"];

const isPageLoad = (request: WebViewNavigation) => request.url === pageUrl;

/** How often the meta line's "Edited …" is measured again. */
const minute = 60_000;

/** iOS's own prompt for the link under the selection: Apply, Remove (for a link), Cancel. */
const showLinkPrompt = (prompt: LinkPrompt, link: DocEditorLink) => {
  Alert.prompt(
    prompt.title,
    prompt.problem ?? "Paste or type a web address.",
    [
      { text: "Cancel", style: "cancel", onPress: link.closeLinkPrompt },
      ...(prompt.canRemove
        ? [{ text: "Remove", style: "destructive" as const, onPress: link.removeLink }]
        : []),
      {
        text: "Apply",
        isPreferred: true,
        onPress: (typed?: string) => link.applyLink(typed ?? ""),
      },
    ],
    "plain-text",
    prompt.value,
    "url",
  );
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
  const { workspace } = useWorkspace();
  const { colors, scheme, spacing } = useTheme();
  const [now, setNow] = useState(Date.now);
  // The WebView, read when a message is sent, and the link made once over it.
  const [{ setView, link }] = useState(() => {
    let view: InstanceType<typeof PageWebView> | null = null;
    return {
      setView: (next: InstanceType<typeof PageWebView> | null) => {
        view = next;
      },
      link: createDocEditorLink({
        docId,
        docs,
        // `react-native-webview`'s message to its page, not `window.postMessage`.
        // oxlint-disable-next-line unicorn/require-post-message-target-origin
        post: (text) => view?.postMessage(text),
        openLink,
        theme: scheme,
        now,
      }),
    };
  });
  const {
    pill,
    notice,
    editing,
    bodyFocused,
    pageKey,
    keyboardBar,
    toolbar,
    commentEnabled,
    pendingComment,
    commentNotice,
    linkPrompt,
    others,
    share,
  } = useSyncExternalStore(link.subscribe, link.view);
  const commentsView = useSyncExternalStore(link.comments.subscribe, link.comments.view);
  // The people `@` offers in a comment; the list changes rarely.
  const viewerId = docs.viewerId();
  const people = useMemo(
    () => sharePeopleOf(workspace.members, viewerId, now),
    [workspace.members, viewerId, now],
  );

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

  // The doc opens from the phone's copy at once; it closes, writing its copies, on leaving.
  useEffect(() => link.start(), [link]);

  useEffect(() => link.setLook(scheme, now), [link, scheme, now]);

  // "Edited 2m ago" stays true while the doc is open.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), minute);
    return () => clearInterval(timer);
  }, []);

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surface }]}>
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
                  backgroundColor: pill === "offline" ? colors.highlight : colors.surfaceMuted,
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
        <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm }}>
          <Banner tone="problem" message={notice} />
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
      <KeyboardAvoidingView behavior="padding" style={styles.fill}>
        <SelectionMenuView
          style={styles.fill}
          // iOS's selection menu offers Comment next to Copy (Paper M4, M11); never to a viewer
          // (M10), nor while the title has the keyboard: its text cannot take a comment.
          commentEnabled={commentEnabled && !(editing && !bodyFocused)}
          onComment={link.requestComment}
        >
          <PageWebView
            // A new key after iOS ended the page's process: a new WebView loads
            // the inline page again (a `reload` would fetch `pageUrl` instead).
            key={pageKey}
            ref={setView}
            source={{ html: editorHtml, baseUrl: pageUrl }}
            originWhitelist={everyOrigin}
            onShouldStartLoadWithRequest={isPageLoad}
            onMessage={(event: WebViewMessageEvent) => link.receive(event.nativeEvent.data)}
            onContentProcessDidTerminate={link.pageEnded}
            style={[styles.fill, { backgroundColor: colors.surface }]}
            containerStyle={{ backgroundColor: colors.surface }}
            // The page keeps nothing on the phone: no cookies, storage or cache.
            incognito
            cacheEnabled={false}
            javaScriptCanOpenWindowsAutomatically={false}
            setSupportMultipleWindows={false}
            allowsLinkPreview={false}
            allowsBackForwardNavigationGestures={false}
            dataDetectorTypes="none"
            keyboardDisplayRequiresUserAction={false}
            hideKeyboardAccessoryView
            automaticallyAdjustContentInsets={false}
            contentInsetAdjustmentBehavior="never"
            decelerationRate="normal"
            webviewDebuggingEnabled={__DEV__}
          />
        </SelectionMenuView>
        {keyboardBar ? (
          <DocKeyboardBar
            toolbar={toolbar}
            onCommand={link.command}
            onEditLink={link.editLink}
            onComment={link.requestComment}
          />
        ) : null}
      </KeyboardAvoidingView>
      <NewCommentSheet
        // The text stays highlighted in the doc until the comment is sent or cancelled.
        draft={pendingComment}
        comments={link.comments}
        people={people}
        offline={commentsView.offline}
        onDone={link.clearPendingComment}
      />
      {pendingComment === null ? (
        <DocCommentsSheet comments={link.comments} view={commentsView} people={people} />
      ) : null}
      <DocShareSheet
        docId={docId}
        visible={sharing && canShare}
        onClose={() => setSharing(false)}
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
  headerActionText: { fontSize: 16, lineHeight: 22, fontWeight: "600" },
});
