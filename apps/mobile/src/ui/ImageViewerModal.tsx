import { StatusBar } from "expo-status-bar";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { MessageFile } from "../lib/wire.ts";
import { shareDownloadedFile } from "../platform/fileTransfer.ts";
import { useChatServices } from "../state/AppSessionProvider.tsx";
import { type FileRead, pictureFailed } from "../state/fileAccess.ts";
import { AppText } from "./AppText.tsx";

/** The large view's dark surround, the same in both appearances, as Photos does. */
const surround = "#000000";
const ink = "#FFFFFF";

/** How far a pinch zooms the picture in. */
const maxZoom = 4;

/**
 * A message's picture over everything: the whole image, read with the
 * session onto the phone and drawn only once its own header says a size
 * the large view may decode, pinch to zoom, with Close and Share (Save
 * Image, AirDrop…). A picture too large to draw can still be downloaded
 * to share, when asked.
 */
export function ImageViewerModal({
  channelId,
  file,
  onClose,
}: {
  readonly channelId: string;
  /** The picture shown, or `null` while closed. */
  readonly file: MessageFile | null;
  readonly onClose: () => void;
}) {
  const { files } = useChatServices();
  const [attempt, setAttempt] = useState(0);
  // Each answer is kept with the picture and attempt it is for, so a new one shows nothing stale.
  const key = file === null ? null : `${file.id} ${String(attempt)}`;
  const [shown, setShown] = useState<{ readonly key: string; readonly read: FileRead } | null>(
    null,
  );
  const [shareFailed, setShareFailed] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [stage, setStage] = useState<{ readonly width: number; readonly height: number } | null>(
    null,
  );
  const read = key !== null && shown?.key === key ? shown.read : null;
  const shareProblem =
    key !== null && shareFailed === key ? "Sharing isn't available right now." : null;
  const isDownloading = key !== null && downloading === key;
  // A re-render hands a new object for the same picture: the read follows its id (in `key`).
  const latestFile = useRef(file);
  useEffect(() => {
    latestFile.current = file;
  }, [file]);

  useEffect(() => {
    let current = true;
    let release: (() => void) | null = null;
    const picture = latestFile.current;
    if (picture !== null && key !== null) {
      void files.picture(channelId, picture, "large").then((result) => {
        if (current) {
          // Kept on the disk while shown and shared.
          release = result.ok ? files.hold(result.uri) : null;
          setShown({ key, read: result });
        }
      });
    }
    return () => {
      current = false;
      release?.();
    };
  }, [channelId, files, key]);

  const share = async () => {
    if (file === null || key === null || read === null) {
      return;
    }
    let uri: string | null = read.ok ? read.uri : null;
    let release: (() => void) | null = null;
    if (uri === null) {
      // Too large to draw: the person asked, so the whole file comes down to share.
      setDownloading(key);
      const whole = await files.download(channelId, file);
      uri = whole.ok ? whole.uri : null;
      release = uri === null ? null : files.hold(uri);
      setDownloading(null);
    }
    try {
      const shared = uri !== null && (await shareDownloadedFile(uri));
      setShareFailed(shared ? null : key);
    } finally {
      release?.();
    }
  };

  const canShare = read !== null && (read.ok || read.tooLarge === true) && !isDownloading;

  return (
    <Modal
      visible={file !== null}
      animationType="fade"
      presentationStyle="fullScreen"
      onRequestClose={onClose}
    >
      {/* oxlint-disable-next-line react/style-prop-object -- expo-status-bar's `style` is a word, not a style. */}
      <StatusBar style="light" />
      <SafeAreaView style={[styles.fill, { backgroundColor: surround }]}>
        <View style={styles.bar}>
          <Pressable accessibilityRole="button" onPress={onClose} hitSlop={12}>
            <AppText variant="callout" style={{ color: ink }}>
              Close
            </AppText>
          </Pressable>
          <AppText
            variant="footnote"
            numberOfLines={1}
            align="center"
            style={[styles.title, { color: ink }]}
          >
            {file?.name ?? ""}
          </AppText>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: !canShare, busy: isDownloading }}
            disabled={!canShare}
            onPress={() => {
              void share();
            }}
            hitSlop={12}
          >
            <AppText variant="callout" style={{ color: ink, opacity: canShare ? 1 : 0.4 }}>
              Share
            </AppText>
          </Pressable>
        </View>
        <View
          style={styles.stage}
          onLayout={({ nativeEvent }) => {
            const { width, height } = nativeEvent.layout;
            setStage({ width, height });
          }}
        >
          {read === null ? (
            <ActivityIndicator accessibilityLabel="Loading picture" color={ink} />
          ) : read.ok ? (
            <ScrollView
              style={styles.fill}
              contentContainerStyle={styles.zoomed}
              maximumZoomScale={maxZoom}
              minimumZoomScale={1}
              centerContent
              bouncesZoom
              showsHorizontalScrollIndicator={false}
              showsVerticalScrollIndicator={false}
            >
              <Image
                accessibilityLabel={file?.name ?? "Picture"}
                accessibilityIgnoresInvertColors
                source={{ uri: read.uri }}
                resizeMode="contain"
                style={stage === null ? styles.fill : stage}
                onError={() => {
                  // Gone from the cache, or bytes that will not draw: Try again downloads it again.
                  if (file !== null && key !== null) {
                    files.forget(file);
                    setShown({ key, read: pictureFailed });
                  }
                }}
              />
            </ScrollView>
          ) : (
            <View style={styles.problem}>
              <AppText variant="callout" align="center" style={{ color: ink }}>
                {read.problem}
              </AppText>
              {read.tooLarge === true ? (
                isDownloading ? (
                  <ActivityIndicator accessibilityLabel="Downloading picture" color={ink} />
                ) : (
                  <AppText variant="footnote" align="center" style={{ color: ink }}>
                    Use Share to save or open it.
                  </AppText>
                )
              ) : null}
              {read.canRetry ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setAttempt(attempt + 1)}
                  hitSlop={12}
                >
                  <AppText variant="callout" style={[styles.action, { color: ink }]}>
                    Try again
                  </AppText>
                </Pressable>
              ) : null}
            </View>
          )}
        </View>
        {shareProblem === null ? null : (
          <View accessibilityRole="alert" style={styles.notice}>
            <AppText variant="footnote" align="center" style={{ color: ink }}>
              {shareProblem}
            </AppText>
          </View>
        )}
      </SafeAreaView>
    </Modal>
  );
}

/**
 * A doc's image over everything, from a file already on the phone (the
 * doc's own image cache, `docMedia.ts`): the same large view as a
 * message's picture, pinch to zoom, with Close and Share (Save Image,
 * AirDrop…). Shows a spinner while the file is being written, and why
 * not with Try again when it could not be.
 */
export function LocalImageViewerModal({
  visible,
  title,
  uri,
  problem,
  onRetry,
  onClose,
}: {
  readonly visible: boolean;
  /** The image's caption, or "Image". */
  readonly title: string;
  /** The image's local file, or `null` while it is being written or could not be. */
  readonly uri: string | null;
  /** Why the image could not be shown, or `null`. */
  readonly problem: string | null;
  readonly onRetry: () => void;
  readonly onClose: () => void;
}) {
  const [shareFailedUri, setShareFailedUri] = useState<string | null>(null);
  const [drawFailed, setDrawFailed] = useState<string | null>(null);
  const [stage, setStage] = useState<{ readonly width: number; readonly height: number } | null>(
    null,
  );
  const failed = uri !== null && drawFailed === uri;
  const shareFailed = visible && uri !== null && shareFailedUri === uri;
  const canShare = uri !== null && !failed;

  const close = () => {
    setShareFailedUri(null);
    setDrawFailed(null);
    onClose();
  };

  const share = async () => {
    if (uri === null) return;
    setShareFailedUri(null);
    const shared = await shareDownloadedFile(uri);
    if (!shared) setShareFailedUri(uri);
  };

  return (
    <Modal
      visible={visible}
      animationType="fade"
      presentationStyle="fullScreen"
      onRequestClose={close}
    >
      {/* oxlint-disable-next-line react/style-prop-object -- expo-status-bar's `style` is a word, not a style. */}
      <StatusBar style="light" />
      <SafeAreaView style={[styles.fill, { backgroundColor: surround }]}>
        <View style={styles.bar}>
          <Pressable accessibilityRole="button" onPress={close} hitSlop={12}>
            <AppText variant="callout" style={{ color: ink }}>
              Close
            </AppText>
          </Pressable>
          <AppText
            variant="footnote"
            numberOfLines={1}
            align="center"
            style={[styles.title, { color: ink }]}
          >
            {title}
          </AppText>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: !canShare }}
            disabled={!canShare}
            onPress={() => {
              void share();
            }}
            hitSlop={12}
          >
            <AppText variant="callout" style={{ color: ink, opacity: canShare ? 1 : 0.4 }}>
              Share
            </AppText>
          </Pressable>
        </View>
        <View
          style={styles.stage}
          onLayout={({ nativeEvent }) => {
            const { width, height } = nativeEvent.layout;
            setStage({ width, height });
          }}
        >
          {problem !== null || failed ? (
            <View style={styles.problem}>
              <AppText variant="callout" align="center" style={{ color: ink }}>
                {problem ?? "Zeke couldn't show this image."}
              </AppText>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setDrawFailed(null);
                  onRetry();
                }}
                hitSlop={12}
              >
                <AppText variant="callout" style={[styles.action, { color: ink }]}>
                  Try again
                </AppText>
              </Pressable>
            </View>
          ) : uri === null ? (
            <ActivityIndicator accessibilityLabel="Loading image" color={ink} />
          ) : (
            <ScrollView
              style={styles.fill}
              contentContainerStyle={styles.zoomed}
              maximumZoomScale={maxZoom}
              minimumZoomScale={1}
              centerContent
              bouncesZoom
              showsHorizontalScrollIndicator={false}
              showsVerticalScrollIndicator={false}
            >
              <Image
                accessibilityLabel={title}
                accessibilityIgnoresInvertColors
                source={{ uri }}
                resizeMode="contain"
                style={stage === null ? styles.fill : stage}
                onError={() => setDrawFailed(uri)}
              />
            </ScrollView>
          )}
        </View>
        {shareFailed ? (
          <View accessibilityRole="alert" style={styles.notice}>
            <AppText variant="footnote" align="center" style={{ color: ink }}>
              Sharing isn't available right now.
            </AppText>
          </View>
        ) : null}
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, alignSelf: "stretch" },
  zoomed: { flexGrow: 1, alignItems: "center", justifyContent: "center" },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    minHeight: 48,
    gap: 12,
  },
  title: { flex: 1 },
  stage: { flex: 1, alignItems: "center", justifyContent: "center" },
  problem: { alignItems: "center", gap: 12, padding: 24 },
  action: { fontWeight: "600", textDecorationLine: "underline" },
  notice: { padding: 12 },
});
