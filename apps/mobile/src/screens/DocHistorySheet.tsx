import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Modal, Pressable, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  docHistoryCopy,
  versionDetailLine,
  versionNowLine,
  versionPreviewConfig,
  versionTimeLabel,
} from "../lib/docHistoryModel.ts";
import { docTitleOf } from "../lib/docsListModel.ts";
import { openLink } from "../platform/openLink.ts";
import type { DocMediaLinkServices } from "../state/docMediaLink.ts";
import {
  createVersionPageLink,
  type DocHistoryController,
  type DocHistoryView,
  type DocVersionPreview,
} from "../state/docHistoryController.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Card } from "../ui/Card.tsx";
import { IconButton } from "../ui/IconButton.tsx";
import { ChevronLeft, ChevronRight, FilePlus } from "../ui/icons.ts";
import { Sheet } from "../ui/Sheet.tsx";
import { type DocPageView, DocPageWebView } from "./DocPageWebView.tsx";

/**
 * Version history (Paper M17): "Now" (the live doc, with who else is in
 * it), then the versions the server kept, newest first. Tapping one opens
 * it read-only over the sheet (M18), with "Open as a new doc"; Back
 * returns to the list. Nothing here can change the open doc.
 */
export function DocHistorySheet({
  docId,
  media,
  history,
  view,
  currentTitle,
  place,
  othersNames,
  now,
  onCopied,
}: {
  readonly docId: string;
  /** The doc's images and link previews, which a version draws read only. */
  readonly media: DocMediaLinkServices;
  readonly history: DocHistoryController;
  readonly view: DocHistoryView;
  /** The doc's title now: a version's title shows only when it differs. */
  readonly currentTitle: string;
  /** Where the doc lives ("# launch", "Private"), for the preview's meta line. */
  readonly place: string;
  /** Who else is in the doc now, by name, for "Now". */
  readonly othersNames: ReadonlyArray<string>;
  readonly now: number;
  /** The server made a new doc from a version, even if the history has closed since. */
  readonly onCopied: () => void;
}) {
  const { colors, spacing } = useTheme();
  const { list } = view;
  const nowLine = versionNowLine(othersNames);
  return (
    <Sheet
      visible={view.open}
      title="Version history"
      onClose={history.closeHistory}
      // Paper M17: Done on the right, in bold, the title centred.
      trailing={{ label: "Done", onPress: history.closeHistory }}
    >
      <Card>
        <View style={[styles.row, { paddingHorizontal: spacing.lg }]}>
          <View style={styles.text}>
            <AppText style={styles.strong}>Now</AppText>
            {nowLine === "" ? null : (
              <AppText variant="footnote" color="secondary" numberOfLines={1}>
                {nowLine}
              </AppText>
            )}
          </View>
          <AppText variant="footnote" color="secondary" style={styles.trailing}>
            Live
          </AppText>
        </View>
        {list.versions.map((version) => (
          <Pressable
            key={version.id}
            accessibilityRole="button"
            accessibilityLabel={`${versionTimeLabel(version.createdAt, now)}, ${versionDetailLine(version, currentTitle)}`}
            accessibilityHint="Shows this version, read only."
            onPress={() => history.select(version)}
            style={({ pressed }) => [
              styles.row,
              { paddingHorizontal: spacing.lg },
              pressed && { backgroundColor: colors.hover },
            ]}
          >
            <View style={styles.text}>
              <AppText numberOfLines={1}>{versionTimeLabel(version.createdAt, now)}</AppText>
              <AppText variant="footnote" color="secondary" numberOfLines={1}>
                {versionDetailLine(version, currentTitle)}
              </AppText>
            </View>
            <View style={[styles.trailing, styles.chevron]}>
              <ChevronRight size={16} color={colors.secondary} strokeWidth={iconStroke.chevron} />
            </View>
          </Pressable>
        ))}
      </Card>
      {list.status === "loading" && list.versions.length === 0 ? (
        <View style={styles.status}>
          <ActivityIndicator accessibilityLabel={docHistoryCopy.loading} color={colors.secondary} />
        </View>
      ) : list.status === "error" ? (
        <Banner
          tone="offline"
          message={list.problem ?? docHistoryCopy.listFailed}
          actionLabel="Try again"
          onAction={history.reload}
        />
      ) : list.status === "ready" && list.versions.length === 0 ? (
        <AppText variant="footnote" color="secondary" align="center">
          {docHistoryCopy.empty}
        </AppText>
      ) : null}
      <VersionPreviewModal
        docId={docId}
        media={media}
        history={history}
        preview={view.preview}
        copying={view.copying}
        copyProblem={view.copyProblem}
        currentTitle={currentTitle}
        place={place}
        now={now}
        onCopied={onCopied}
      />
    </Sheet>
  );
}

/** An earlier version, read only, over the history (Paper M18). */
function VersionPreviewModal({
  docId,
  media,
  history,
  preview,
  copying,
  copyProblem,
  currentTitle,
  place,
  now,
  onCopied,
}: {
  readonly docId: string;
  readonly media: DocMediaLinkServices;
  readonly history: DocHistoryController;
  readonly preview: DocVersionPreview | null;
  readonly copying: boolean;
  readonly copyProblem: string | null;
  readonly currentTitle: string;
  readonly place: string;
  readonly now: number;
  readonly onCopied: () => void;
}) {
  const { colors } = useTheme();
  // Kept while the preview closes, so its words never change under the animation.
  const [shown, setShown] = useState(preview);
  if (preview !== null && preview !== shown) {
    setShown(preview);
  }
  const target = preview ?? shown;
  const version = target?.version;
  return (
    <Modal
      visible={preview !== null}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={history.closePreview}
    >
      <SafeAreaView style={[styles.fill, { backgroundColor: colors.docCanvas }]}>
        <View style={[styles.header, { borderBottomColor: colors.border }]}>
          <IconButton
            accessibilityLabel="Back to version history"
            // Not while the version is being opened as a new doc: its answer opens it.
            disabled={copying}
            onPress={history.closePreview}
          >
            <ChevronLeft
              size={24}
              color={copying ? colors.disabled : colors.onSurface}
              strokeWidth={iconStroke.strong}
            />
          </IconButton>
          <View style={styles.headerTitle}>
            <AppText
              variant="headline"
              accessibilityRole="header"
              numberOfLines={1}
              maxFontSizeMultiplier={1.3}
              style={styles.versionTime}
            >
              {version === undefined ? "" : versionTimeLabel(version.createdAt, now)}
            </AppText>
            {version === undefined ? null : (
              <AppText
                variant="caption"
                color="secondary"
                numberOfLines={1}
                maxFontSizeMultiplier={1.3}
                style={styles.plain}
              >
                {versionDetailLine(version, currentTitle)}
              </AppText>
            )}
          </View>
        </View>
        <View style={styles.fill}>
          {target?.status === "ready" ? (
            <VersionPage
              // A new page for each version: nothing of one carries into the next.
              key={target.version.id}
              docId={docId}
              media={media}
              snapshot={target.snapshot}
              title={docTitleOf(target.version.title)}
              place={place}
              onError={history.previewFailed}
            />
          ) : target?.status === "error" ? (
            <View style={styles.message}>
              <AppText color="secondary" align="center">
                {target.problem}
              </AppText>
            </View>
          ) : (
            <View style={styles.message}>
              <ActivityIndicator
                accessibilityLabel={docHistoryCopy.opening}
                color={colors.secondary}
              />
            </View>
          )}
        </View>
        <View
          style={[
            styles.bar,
            { backgroundColor: colors.surfacePaper, borderTopColor: colors.border },
          ]}
        >
          {copyProblem === null ? null : (
            <View accessibilityRole="alert">
              <AppText variant="footnote" color="problem">
                {copyProblem}
              </AppText>
            </View>
          )}
          <OpenAsNewDocButton
            disabled={target?.status !== "ready" || copying}
            busy={copying}
            onPress={() => {
              void history.openAsNewDoc().then((made) => {
                if (made !== null) onCopied();
              });
            }}
          />
        </View>
      </SafeAreaView>
    </Modal>
  );
}

/** Paper M18's button: ink, at least 46 tall, a new-doc icon, then the words. */
function OpenAsNewDocButton({
  disabled,
  busy,
  onPress,
}: {
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Open as a new doc"
      accessibilityHint="Makes a new private doc from this version. The current doc stays as it is."
      accessibilityState={{ disabled, busy }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.openButton,
        { backgroundColor: colors.primary },
        pressed && styles.pressed,
        disabled && !busy && styles.disabled,
      ]}
    >
      {busy ? (
        <ActivityIndicator color={colors.primaryForeground} />
      ) : (
        <>
          <FilePlus size={17} color={colors.primaryForeground} strokeWidth={iconStroke.strong} />
          <AppText
            variant="body"
            numberOfLines={1}
            maxFontSizeMultiplier={1.3}
            style={[styles.strong, styles.openLabel, { color: colors.primaryForeground }]}
          >
            Open as a new doc
          </AppText>
        </>
      )}
    </Pressable>
  );
}

/**
 * The version in the doc's own editor page, read only, with no comments or
 * cursors; its images and link previews draw from the doc's, never resolved.
 */
function VersionPage({
  docId,
  media,
  snapshot,
  title,
  place,
  onError,
}: {
  readonly docId: string;
  readonly media: DocMediaLinkServices;
  readonly snapshot: string;
  readonly title: string;
  readonly place: string;
  readonly onError: () => void;
}) {
  const { colors, scheme } = useTheme();
  const [pageKey, setPageKey] = useState(0);
  const [{ setView, link }] = useState(() => {
    let page: DocPageView | null = null;
    return {
      setView: (next: DocPageView | null) => {
        page = next;
      },
      link: createVersionPageLink({
        // `react-native-webview`'s message to its page, not `window.postMessage`.
        // oxlint-disable-next-line unicorn/require-post-message-target-origin
        post: (text) => page?.postMessage(text),
        openLink,
        onError,
        media: { docId, services: media },
      }),
    };
  });
  // Answers still out when the preview closes go nowhere.
  useEffect(() => {
    link.start();
    return link.stop;
  }, [link]);
  const config = useMemo(
    () => versionPreviewConfig({ title, place, theme: scheme }),
    [title, place, scheme],
  );
  // The version goes to the page once; a new look (light or dark) after that.
  const shownOnce = useRef(false);
  useEffect(() => {
    if (shownOnce.current) {
      link.setConfig(config);
      return;
    }
    shownOnce.current = true;
    link.show(snapshot, config);
  }, [link, snapshot, config]);
  return (
    <DocPageWebView
      key={pageKey}
      viewRef={setView}
      onMessage={link.receive}
      onEnded={() => {
        link.pageEnded();
        setPageKey((key) => key + 1);
      }}
      backgroundColor={colors.docCanvas}
    />
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  // Paper M17: 64-point rows, 12 between the words and a 72-point trailing slot.
  row: { minHeight: 64, flexDirection: "row", alignItems: "center", gap: 12 },
  text: { flex: 1, minWidth: 0 },
  strong: { fontWeight: "600" },
  trailing: { width: 72, flexShrink: 0, textAlign: "right" },
  chevron: { alignItems: "flex-end" },
  status: { paddingVertical: 16, alignItems: "center" },
  // Paper M18: a bar at least 44 tall, Back on the left, the time and its line centred.
  header: {
    minHeight: 44,
    paddingVertical: 4,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 4,
    paddingRight: 4,
    borderBottomWidth: 1,
  },
  headerTitle: { flex: 1, alignItems: "center", paddingRight: 36, minWidth: 0 },
  versionTime: { fontWeight: "700" },
  plain: { letterSpacing: 0, fontWeight: "400", lineHeight: 14 },
  message: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  bar: { paddingVertical: 10, paddingHorizontal: 16, borderTopWidth: 1, gap: 8 },
  openButton: {
    minHeight: 46,
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  openLabel: { flexShrink: 1 },
  pressed: { opacity: 0.85 },
  disabled: { opacity: 0.45 },
});
