import { useEffect, useRef, useState } from "react";
import {
  type AccessibilityActionEvent,
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  View,
} from "react-native";
import { extensionBadge, fileSizeLabel, fileViewOf, tileSizeOf } from "../lib/fileModel.ts";
import type { MessageFile, SlackFile } from "../lib/wire.ts";
import { openDownloadedFile } from "../platform/fileTransfer.ts";
import { openLink } from "../platform/openLink.ts";
import { useChatServices } from "../state/AppSessionProvider.tsx";
import { type FileRead, pictureFailed, type PictureUse } from "../state/fileAccess.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";
import { ImageViewerModal } from "./ImageViewerModal.tsx";

/**
 * A message's files: each picture as a tile (its preview, or the image
 * itself when small), a picture with nothing small to draw as a quiet
 * tile, and every other file (SVG and HTML included) as a card that
 * downloads it with the session and opens it in Quick Look. A Slack
 * message's files still being copied, or left in Slack, follow.
 */
const longPressActionProps = (onMessageActions: (() => void) | undefined) =>
  onMessageActions === undefined
    ? {}
    : {
        onLongPress: onMessageActions,
        delayLongPress: 300,
        accessibilityActions: [{ name: "longpress", label: "Message actions" }],
        onAccessibilityAction: (event: AccessibilityActionEvent) => {
          if (event.nativeEvent.actionName === "longpress") {
            onMessageActions();
          }
        },
      };

export function MessageFiles({
  channelId,
  files,
  slackFiles,
  onMessageActions,
}: {
  readonly channelId: string;
  readonly files: ReadonlyArray<MessageFile>;
  readonly slackFiles: ReadonlyArray<SlackFile>;
  readonly onMessageActions?: () => void;
}) {
  const { spacing } = useTheme();
  const [viewing, setViewing] = useState<MessageFile | null>(null);
  if (files.length === 0 && slackFiles.length === 0) {
    return null;
  }
  return (
    <View style={{ gap: spacing.xs }}>
      {files.map((file) => {
        const view = fileViewOf(file);
        if (view.kind === "tile") {
          return (
            <PictureTile
              key={file.id}
              channelId={channelId}
              file={file}
              use={view.source === "preview" ? "tile-preview" : "tile-image"}
              onOpen={() => setViewing(file)}
              {...(onMessageActions === undefined ? {} : { onMessageActions })}
            />
          );
        }
        if (view.kind === "picture") {
          return (
            <PictureCard
              key={file.id}
              file={file}
              onOpen={() => setViewing(file)}
              {...(onMessageActions === undefined ? {} : { onMessageActions })}
            />
          );
        }
        return (
          <FileCard
            key={file.id}
            channelId={channelId}
            file={file}
            {...(onMessageActions === undefined ? {} : { onMessageActions })}
          />
        );
      })}
      {slackFiles.map((file) => (
        <SlackFileCard
          key={`slack-${String(file.position)}`}
          file={file}
          {...(onMessageActions === undefined ? {} : { onMessageActions })}
        />
      ))}
      <ImageViewerModal channelId={channelId} file={viewing} onClose={() => setViewing(null)} />
    </View>
  );
}

/** A picture's tile, at the size its claimed shape clamps to, with loading, failure and Try again. */
function PictureTile({
  channelId,
  file,
  use,
  onOpen,
  onMessageActions,
}: {
  readonly channelId: string;
  readonly file: MessageFile;
  readonly use: PictureUse;
  readonly onOpen: () => void;
  readonly onMessageActions?: () => void;
}) {
  const { colors, radii } = useTheme();
  const { files } = useChatServices();
  const [attempt, setAttempt] = useState(0);
  // Each answer is kept with the read it is for, so Try again shows loading, never the old failure.
  const key = `${file.id} ${use} ${String(attempt)}`;
  const [shown, setShown] = useState<{ readonly key: string; readonly read: FileRead } | null>(
    null,
  );
  const read = shown?.key === key ? shown.read : null;
  const size = tileSizeOf(file);
  // A re-render hands a new object for the same file: the read follows its id (in `key`).
  const latestFile = useRef(file);
  useEffect(() => {
    latestFile.current = file;
  }, [file]);

  useEffect(() => {
    let current = true;
    void files.picture(channelId, latestFile.current, use).then((result) => {
      if (current) {
        setShown({ key, read: result });
      }
    });
    return () => {
      current = false;
    };
  }, [channelId, files, use, key]);

  const failed = read !== null && !read.ok ? read : null;
  return (
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={`${file.name}, picture`}
      accessibilityHint={
        failed?.canRetry === true ? "Loads the picture again" : "Opens the picture"
      }
      onPress={failed?.canRetry === true ? () => setAttempt(attempt + 1) : onOpen}
      {...longPressActionProps(onMessageActions)}
      style={[
        styles.tile,
        {
          width: size.width,
          height: size.height,
          borderRadius: radii.md,
          borderColor: colors.border,
          backgroundColor: colors.surfaceMuted,
        },
      ]}
    >
      {read === null ? (
        <ActivityIndicator accessibilityLabel="Loading picture" color={colors.secondary} />
      ) : read.ok ? (
        <Image
          accessibilityIgnoresInvertColors
          source={{ uri: read.uri }}
          resizeMode="cover"
          style={StyleSheet.absoluteFill}
          onError={() => {
            // Gone from the cache, or bytes that will not draw: read it again on Try again.
            files.forget(file);
            setShown({ key, read: pictureFailed });
          }}
        />
      ) : (
        <View style={styles.tileProblem}>
          <AppText variant="footnote" color="secondary" align="center">
            {read.problem}
          </AppText>
          {read.canRetry ? (
            <AppText variant="footnote" color="tertiaryInk" style={styles.bold}>
              Try again
            </AppText>
          ) : null}
        </View>
      )}
    </Pressable>
  );
}

/** The quiet shell every card shares: a badge, a name and a line under it. */
function CardShell({
  badge,
  name,
  detail,
  detailTone = "secondary",
  busy = false,
  accessibilityLabel,
  accessibilityHint,
  onPress,
  onMessageActions,
}: {
  readonly badge: string;
  readonly name: string;
  readonly detail: string;
  readonly detailTone?: "secondary" | "problem";
  readonly busy?: boolean;
  readonly accessibilityLabel: string;
  readonly accessibilityHint?: string;
  readonly onPress?: () => void;
  readonly onMessageActions?: () => void;
}) {
  const { colors, radii, spacing } = useTheme();
  const canTap = onPress !== undefined && !busy;
  const interactive = canTap || onMessageActions !== undefined;
  return (
    <Pressable
      accessibilityRole={onPress === undefined ? "text" : "button"}
      accessibilityLabel={accessibilityLabel}
      {...(accessibilityHint === undefined ? {} : { accessibilityHint })}
      accessibilityState={{ busy, disabled: onPress === undefined }}
      disabled={!interactive}
      onPress={canTap ? onPress : undefined}
      {...longPressActionProps(onMessageActions)}
      style={({ pressed }) => [
        styles.card,
        {
          borderRadius: radii.md,
          borderColor: colors.border,
          backgroundColor: pressed && canTap ? colors.hover : colors.surface,
          padding: spacing.sm,
          gap: spacing.md,
        },
      ]}
    >
      <View
        style={[styles.badge, { borderRadius: radii.sm, backgroundColor: colors.surfaceMuted }]}
      >
        <AppText variant="caption" color="secondary" numberOfLines={1}>
          {badge}
        </AppText>
      </View>
      <View style={styles.cardText}>
        <AppText variant="callout" numberOfLines={1}>
          {name}
        </AppText>
        <AppText variant="caption" color={detailTone} numberOfLines={2}>
          {detail}
        </AppText>
      </View>
      {busy ? <ActivityIndicator color={colors.secondary} /> : null}
    </Pressable>
  );
}

/** A picture too large to draw in the list: it opens in the large view. */
function PictureCard({
  file,
  onOpen,
  onMessageActions,
}: {
  readonly file: MessageFile;
  readonly onOpen: () => void;
  readonly onMessageActions?: () => void;
}) {
  return (
    <CardShell
      badge={extensionBadge(file.name)}
      name={file.name}
      detail={`${fileSizeLabel(file.size)} · Tap to view`}
      accessibilityLabel={`${file.name}, picture, ${fileSizeLabel(file.size)}`}
      accessibilityHint="Opens the picture"
      onPress={onOpen}
      {...(onMessageActions === undefined ? {} : { onMessageActions })}
    />
  );
}

/** Any other file: downloaded with the session, with its progress, then opened in Quick Look. */
function FileCard({
  channelId,
  file,
  onMessageActions,
}: {
  readonly channelId: string;
  readonly file: MessageFile;
  readonly onMessageActions?: () => void;
}) {
  const { files } = useChatServices();
  const [busy, setBusy] = useState(false);
  const [percent, setPercent] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const open = async () => {
    setBusy(true);
    setProblem(null);
    setPercent(null);
    const read = await files.download(channelId, file, (written, total) => {
      if (total > 0) {
        setPercent(Math.min(100, Math.floor((written / total) * 100)));
      }
    });
    if (!read.ok) {
      setBusy(false);
      setProblem(read.problem);
      return;
    }
    const opened = await openDownloadedFile(read.uri);
    setBusy(false);
    setProblem(opened ? null : "This file can't be opened on this phone.");
  };

  const size = fileSizeLabel(file.size);
  const detail =
    problem ??
    (busy ? (percent === null ? "Downloading…" : `Downloading ${String(percent)}%`) : size);
  return (
    <CardShell
      badge={extensionBadge(file.name)}
      name={file.name}
      detail={detail}
      detailTone={problem === null ? "secondary" : "problem"}
      busy={busy}
      accessibilityLabel={`${file.name}, ${size}${problem === null ? "" : `, ${problem}`}`}
      accessibilityHint="Downloads and opens the file"
      onPress={() => {
        void open();
      }}
      {...(onMessageActions === undefined ? {} : { onMessageActions })}
    />
  );
}

/** A Slack file not yet in Zeke: on its way, or left in Slack with its link. */
function SlackFileCard({
  file,
  onMessageActions,
}: {
  readonly file: SlackFile;
  readonly onMessageActions?: () => void;
}) {
  const size = file.size === null ? null : fileSizeLabel(file.size);
  const state = file.state === "copying" ? "Copying from Slack…" : "In Slack";
  const link = file.link;
  return (
    <CardShell
      badge={extensionBadge(file.name)}
      name={file.name}
      detail={[size, state, link === null ? null : "Open in Slack"]
        .filter((part) => part !== null)
        .join(" · ")}
      accessibilityLabel={`${file.name}, ${state}`}
      {...(link === null
        ? {}
        : { accessibilityHint: "Opens the file in Slack", onPress: () => openLink(link) })}
      {...(onMessageActions === undefined ? {} : { onMessageActions })}
    />
  );
}

const styles = StyleSheet.create({
  tile: {
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
  },
  tileProblem: { alignItems: "center", gap: 4, padding: 12 },
  card: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 320,
  },
  badge: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  cardText: { flex: 1, minWidth: 0, gap: 2 },
  bold: { fontWeight: "600" },
});
