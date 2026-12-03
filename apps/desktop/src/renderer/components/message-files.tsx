import { messageFileUrl } from "@zeke/shared/messageFileUrls";
import {
  ExternalLinkIcon,
  FileAudioIcon,
  FileTextIcon,
  ImageIcon,
  type LucideIcon,
  VideoIcon,
} from "lucide-react";
import { formatFileSize } from "@zeke/shared/fileSizes";
import {
  memo,
  type CSSProperties,
  type FocusEvent,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { fileDetail, percentOf } from "../lib/fileWords.ts";
import {
  downloadAgainLabel,
  downloadFailedLine,
  downloadingLine,
  fileGoneSentence,
  filePlaceOf,
  filesNotCarriedOverWords,
  filesOfKey,
  imageTile,
  type MessageFileValues,
  type MessagePlace,
  pdfUnopenableDetail,
  singleImageBox,
  slackFileDetail,
  slackFilePlaceOf,
  type SlackFileValues,
  slackFilesOfKey,
  shapeOf,
  showInFinderLabel,
  splitFiles,
  tileBoxOf,
  tileNotLoadedSentence,
  tileSourceOf,
  tilesLabel,
} from "../lib/messageFiles.ts";
import { MessageAudio } from "./message-audio.tsx";
import { listScroller, listTextBox } from "./message-delete.tsx";
import { MessagePdf } from "./message-pdf.tsx";
import { MessageVideo } from "./message-video.tsx";
import {
  downloadingTooFastSentence,
  slackFileTryLaterWords,
  slackFileUnreachableSentence,
} from "@zeke/shared/slackFiles";
import { useReducedMotion } from "../lib/useReducedMotion.ts";
import {
  createDownloadAnnouncer,
  DownloadAnnouncerContext,
  MessagePlaceContext,
  useFileState,
  useMessageFileActions,
  useDownloadAnnouncement,
  usePictureTries,
  useSlackFileDownload,
} from "../lib/useMessageFiles.ts";
import { DownloadMark, FileCard } from "./file-tile.tsx";
import { Button, PlainButton } from "./ui/button.tsx";
import { Progress } from "./ui/progress.tsx";

/**
 * The files of a saved message, under its text: its pictures first (one
 * in a box of its own shape up to 360 by 280, several as 150 by 110 tiles
 * in wrapping rows; videos and PDFs among them), then a sound's row or a card for
 * every other file, in order, then, for a
 * message from Slack, a card for each Slack file not among its files
 * ({@link SlackFileCard}). Memoised on plain values, like the row that
 * draws it: the row passes its files as one string (`filesKeyOf`), and
 * its Slack files as another (`slackFilesKeyOf`). Only the tiles and
 * cards of its own files read the main process's files view
 * (`useFileState`), so a download's progress renders them alone, and
 * opening a picture large renders none of them.
 */
export const MessageFiles = memo(function MessageFiles({
  filesKey,
  slackFilesKey,
  messageId,
  authorName,
  sentAt,
  onOpenSlackFile,
}: {
  filesKey: string | null;
  /** Its Slack files not among its files, as `slackFilesKeyOf` writes them; `null` for none. */
  slackFilesKey: string | null;
  messageId: string;
  /** For the large view's line; `null` for an account that no longer exists. */
  authorName: string | null;
  sentAt: string;
  /** "Open in Slack" on a Slack file's card: names the message and the file's position. */
  onOpenSlackFile: (messageId: string, position: number) => void;
}) {
  const place = useContext(MessagePlaceContext);
  const { tiles, images, others } = useMemo(() => splitFiles(filesOfKey(filesKey)), [filesKey]);
  const slackFiles = useMemo(() => slackFilesOfKey(slackFilesKey), [slackFilesKey]);
  // Pictures and cards of the message's own files need the list's place;
  // Slack's cards only name the message.
  const ownShown = place !== null && tiles.length + others.length > 0;
  if (!ownShown && slackFiles.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-col gap-1.5 pt-1.5">
      {ownShown ? (
        <OwnFiles
          place={place}
          messageId={messageId}
          tiles={tiles}
          images={images}
          others={others}
          authorName={authorName}
          sentAt={sentAt}
        />
      ) : null}
      {slackFiles.length === 0 ? null : (
        <ul aria-label="Files from Slack" className="flex flex-col gap-1.5">
          {slackFiles.map((file) => (
            <li key={file.position}>
              {file.downloadable && file.state === "in-slack" && place !== null ? (
                <DownloadableSlackFileCard
                  place={place}
                  messageId={messageId}
                  file={file}
                  onOpenSlackFile={onOpenSlackFile}
                />
              ) : (
                <SlackFileCard
                  messageId={messageId}
                  file={file}
                  onOpenSlackFile={onOpenSlackFile}
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});

/**
 * A message's own files: its tiles (pictures, videos and PDFs, in its order),
 * then its rows (sounds and cards, in its order), as {@link MessageFiles}
 * lays them out. A message of
 * pictures alone lays them out as before: one in its own box, several as
 * tiles; a video or a PDF takes its own box among them.
 */
function OwnFiles({
  place,
  messageId,
  tiles,
  images,
  others,
  authorName,
  sentAt,
}: {
  place: MessagePlace;
  messageId: string;
  tiles: ReadonlyArray<MessageFileValues>;
  images: ReadonlyArray<MessageFileValues>;
  others: ReadonlyArray<MessageFileValues>;
  authorName: string | null;
  sentAt: string;
}) {
  const picture = { place, messageId, images, authorName, sentAt };
  const tileOf = (file: MessageFileValues, alone: boolean) =>
    shapeOf(file) === "video" ? (
      <PlayableVideo place={place} messageId={messageId} file={file} box={tileBoxOf(file, alone)} />
    ) : shapeOf(file) === "pdf" ? (
      <ReadablePdf
        place={place}
        messageId={messageId}
        file={file}
        width={tileBoxOf(file, alone).width}
        authorName={authorName}
        sentAt={sentAt}
      />
    ) : (
      <MessageImage
        {...picture}
        index={images.indexOf(file)}
        box={alone ? singleImageBox(file.width, file.height) : imageTile}
        scales={alone}
      />
    );
  return (
    <>
      {tiles.length === 1 ? (
        tileOf(tiles[0]!, true)
      ) : tiles.length > 1 ? (
        <ul aria-label={tilesLabel(tiles)} className="flex flex-wrap items-start gap-1.5">
          {tiles.map((file) => (
            <li key={file.id} className="max-w-full">
              {tileOf(file, false)}
            </li>
          ))}
        </ul>
      ) : null}
      {others.length === 0 ? null : (
        <ul aria-label="Files" className="flex flex-col gap-1.5">
          {others.map((file) => (
            <li key={file.id}>
              {shapeOf(file) === "audio" ? (
                <PlayableAudio place={place} messageId={messageId} file={file} />
              ) : (
                <MessageFileCard place={place} messageId={messageId} file={file} />
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/**
 * A Slack file of a message from Slack that is not one of its files, as a
 * {@link FileCard}: its name, and under it its size when Slack said one
 * and where it is (`slackFileDetail`). One on its way into Zeke
 * (`copying`) is quiet (dimmed) and offers nothing: it becomes one of the
 * message's own files when its copy lands. One left in Slack offers "Open
 * in Slack" as the card's own press when it has a Slack address
 * (`opensInSlack`); the press names the message and the file's position,
 * never an address.
 */
function SlackFileCard({
  messageId,
  file,
  onOpenSlackFile,
}: {
  messageId: string;
  file: SlackFileValues;
  onOpenSlackFile: (messageId: string, position: number) => void;
}) {
  const opens = file.state === "in-slack" && file.opensInSlack;
  return (
    <FileCard
      name={file.name}
      detail={slackFileDetail(file)}
      dimmed={file.state === "copying"}
      {...(opens
        ? {
            pressLabel: `Open ${file.name} in Slack`,
            onPress: () => onOpenSlackFile(messageId, file.position),
            trailing: (
              <ExternalLinkIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            ),
          }
        : {})}
    />
  );
}

/**
 * A Slack file left in Slack that the server can stream from Slack
 * (`downloadable`), as a {@link FileCard} whose press is Download, as a
 * message file's card ({@link MessageFileCard}): the press names the
 * message and the file's position (`downloadSlackFile`), and the main
 * process saves it to the Downloads folder and shows it in Finder. While
 * it downloads, the card says how far with a thin bar; once done, it
 * offers Show in Finder and a press saves another copy; once failed, or
 * when Slack asked to wait (with how long the server said), or when the
 * person is downloading too fast, it says so and a press tries again. When
 * nobody connected to Slack can reach it the card says so, dimmed, and
 * its press does nothing; a file gone says so and offers nothing. "Open in
 * Slack", when the file has a Slack address, is a small button of its own
 * at the card's right, in every state but gone. Its height is a file
 * card's, whatever it says.
 */
function DownloadableSlackFileCard({
  place,
  messageId,
  file,
  onOpenSlackFile,
}: {
  place: MessagePlace;
  messageId: string;
  file: SlackFileValues;
  onOpenSlackFile: (messageId: string, position: number) => void;
}) {
  const download = useSlackFileDownload(place.accountId, messageId, file.position);
  const actions = useMessageFileActions();
  const status = download?.status;
  const markAsked = useDownloadAnnouncement(status, file.name);
  const save = () => {
    markAsked();
    return actions.downloadSlackFile(slackFilePlaceOf(place, messageId, file.position));
  };
  const openInSlack = file.opensInSlack ? (
    // A plain button: a channel of Slack files mounts one per card.
    <PlainButton
      variant="ghost"
      size="icon-sm"
      // Above the card's own button, which lies under the card's content.
      className="relative shrink-0 text-muted-foreground"
      aria-label={`Open ${file.name} in Slack`}
      title="Open in Slack"
      onClick={() => onOpenSlackFile(messageId, file.position)}
    >
      <ExternalLinkIcon aria-hidden className="size-4" />
    </PlainButton>
  ) : null;
  if (status === "gone") {
    return <FileCard name={file.name} detail={fileGoneSentence} dimmed />;
  }
  if (status === "unreachable") {
    return (
      <FileCard
        name={file.name}
        detail={slackFileUnreachableSentence}
        dimmed
        trailing={openInSlack ?? undefined}
      />
    );
  }
  if (status === "downloading") {
    return (
      <DownloadingFileCard
        name={file.name}
        received={download?.received ?? 0}
        size={download?.size ?? 0}
        onPress={save}
        trailing={openInSlack}
      />
    );
  }
  if (status === "failed") {
    return <FailedDownloadCard name={file.name} onPress={save} trailing={openInSlack} />;
  }
  if (status === "too-fast") {
    return (
      <FailedDownloadCard
        name={file.name}
        detail={downloadingTooFastSentence}
        problem={false}
        onPress={save}
        trailing={openInSlack}
      />
    );
  }
  if (status === "later") {
    return (
      <FailedDownloadCard
        name={file.name}
        detail={slackFileTryLaterWords(download?.retryAfterSeconds)}
        problem={false}
        onPress={save}
        trailing={openInSlack}
      />
    );
  }
  return (
    <DownloadableFileCard
      name={file.name}
      detail={slackFileDetail(file)}
      savedName={status === "done" ? (download?.savedName ?? file.name) : undefined}
      onPress={save}
      onShowInFinder={() =>
        actions.showSlackFileInFinder(place.accountId, messageId, file.position)
      }
      trailing={openInSlack}
    />
  );
}

/**
 * A file card while its download is on its way: how far in words and a
 * thin bar along its bottom; its press is there but does nothing.
 * `trailing` sits at its right (a Slack file's "Open in Slack").
 */
function DownloadingFileCard({
  name,
  received,
  size,
  onPress,
  trailing,
}: {
  name: string;
  received: number;
  size: number;
  onPress: () => unknown;
  trailing: ReactNode;
}) {
  const percent = percentOf(received, size);
  return (
    <FileCard
      name={name}
      detail={downloadingLine(percent)}
      pressLabel={`Downloading ${name}`}
      onPress={onPress}
      pressDisabled
      trailing={trailing ?? undefined}
      footer={
        // Hidden from screen readers: the card's button names it, and
        // its words say how far.
        <Progress
          aria-hidden="true"
          value={percent}
          max={100}
          getValueLabel={() => `${percent}%`}
          className="absolute right-3 bottom-1.5 left-3 w-auto"
        />
      }
    />
  );
}

/**
 * A file card whose download failed (or, for a Slack file, waits on
 * Slack): it says so, and its press tries again, with the download icon
 * at its right as a card that can be downloaded shows, then `trailing`.
 */
function FailedDownloadCard({
  name,
  detail = downloadFailedLine,
  problem = true,
  onPress,
  trailing = null,
}: {
  name: string;
  detail?: string;
  /** Drawn as a problem; Slack asking to wait is not one. */
  problem?: boolean;
  onPress: () => unknown;
  trailing?: ReactNode;
}) {
  return (
    <FileCard
      name={name}
      problem={problem}
      detail={detail}
      pressLabel={downloadAgainLabel(name)}
      onPress={onPress}
      trailing={
        <>
          <DownloadMark />
          {trailing}
        </>
      }
    />
  );
}

/**
 * A file card that can be downloaded: a press saves it. Once a copy was
 * saved (`savedName`, the latest copy's name), it offers Show in Finder in
 * place of the download icon, and a press saves another copy. `trailing`
 * follows at its right.
 */
function DownloadableFileCard({
  name,
  detail,
  savedName,
  onPress,
  onShowInFinder,
  trailing = null,
  icon,
}: {
  name: string;
  detail: string;
  icon?: LucideIcon | undefined;
  savedName: string | undefined;
  onPress: () => unknown;
  onShowInFinder: () => unknown;
  trailing?: ReactNode;
}) {
  return (
    <FileCard
      name={name}
      detail={detail}
      {...(icon === undefined ? {} : { icon })}
      pressLabel={savedName !== undefined ? `Download ${name} again` : `Download ${name}`}
      onPress={onPress}
      trailing={
        <>
          {savedName !== undefined ? (
            <Button
              variant="ghost"
              size="md"
              // Above the card's own button, which lies under the card's content.
              className="relative shrink-0"
              // Names the copy it shows: the latest saved, "report (1).pdf"
              // once "report.pdf" was taken.
              aria-label={showInFinderLabel(savedName)}
              onClick={onShowInFinder}
            >
              Show in Finder
            </Button>
          ) : (
            <DownloadMark />
          )}
          {trailing}
        </>
      }
    />
  );
}

/**
 * One picture of a message, in `box` (reserved before it loads, so the
 * row never jumps), radius 8. A tile keeps its box and crops the picture
 * to it; a message's only picture (`scales`) keeps the box's shape, its
 * picture's own, and scales down whole when the column is narrower (the
 * thread panel, a narrow window: `aspect-ratio` with `max-width`), so it
 * is never cropped at the sides. It is a button named "Open <name>"
 * that opens the large view at it. Its picture is an `<img>` of the main
 * process's `zeke-file:` address (`previewSourceOf` says which bytes), or
 * for one with no picture small enough to show, a placeholder. A file the
 * server no longer has says so and loads nothing; a picture that waits for
 * the connection, or failed to load, says {@link tileNotLoadedSentence} with Try
 * again, and loads again by itself when the view's `attempt` grows. One
 * the main process refused for its own header (`tileRefused`) is a
 * placeholder, whatever its `<img>` said, and asks nothing again. With
 * reduced motion on, an animated picture (a GIF) shows only its preview,
 * a still, never the whole picture: a placeholder when it has none.
 */
function MessageImage({
  place,
  messageId,
  images,
  index,
  authorName,
  sentAt,
  box,
  scales = false,
}: {
  place: MessagePlace;
  messageId: string;
  images: ReadonlyArray<MessageFileValues>;
  index: number;
  authorName: string | null;
  sentAt: string;
  box: { readonly width: number; readonly height: number };
  /** A message's only picture: scales down whole in a narrower column. */
  scales?: boolean;
}) {
  const file = images[index]!;
  const state = useFileState(place.accountId, file.id);
  const actions = useMessageFileActions();
  const tries = usePictureTries(state.attempt);
  // With reduced motion, an animated picture shows only its still preview.
  const reduced = useReducedMotion();
  // `max-w-full` on each: a tile's box is fixed, the only picture's
  // height follows its width.
  const size: CSSProperties = scales
    ? { width: box.width, aspectRatio: `${box.width} / ${box.height}` }
    : { width: box.width, height: box.height };

  if (state.unavailable) {
    return (
      <div
        style={size}
        className="flex max-w-full items-center justify-center rounded-lg border bg-secondary px-3 text-center text-xs/4 text-muted-foreground"
      >
        {fileGoneSentence}
      </div>
    );
  }
  if ((state.waiting || tries.failed) && !state.tileRefused) {
    return (
      <div
        style={size}
        className="flex max-w-full flex-col items-center justify-center gap-0.5 rounded-lg bg-secondary px-3 text-center text-xs/4 text-muted-foreground"
      >
        <span>{tileNotLoadedSentence}</span>
        <Button
          variant="inline"
          size="inline"
          className="text-xs/4 font-medium text-foreground underline decoration-1"
          aria-label={`Try again: ${file.name}`}
          onClick={() => {
            tries.tryAgain();
            return actions.retry(place.accountId, file.id);
          }}
        >
          Try again
        </Button>
      </div>
    );
  }
  const source = state.tileRefused ? "none" : tileSourceOf(file, reduced);
  return (
    // A plain button: a channel of pictures mounts one per tile.
    <PlainButton
      variant="ghost"
      aria-label={`Open ${file.name}`}
      title={file.name}
      style={size}
      className="max-w-full overflow-hidden rounded-lg bg-secondary p-0 hover:bg-secondary"
      onClick={(event) =>
        actions.openLarge({
          place,
          messageId,
          images,
          index,
          authorName,
          sentAt,
          opener: event.currentTarget,
        })
      }
    >
      {source === "none" ? (
        <ImageIcon aria-hidden="true" className="text-muted-foreground" />
      ) : (
        <img
          // The tile's address, whichever bytes it shows (`source`): the
          // main process serves a whole image there only within a tile's
          // bounds, never the large view's.
          src={tries.addressOf(messageFileUrl(filePlaceOf(place, messageId, file.id), "preview"))}
          alt={file.name}
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={tries.loadFailed}
          className="size-full object-cover"
        />
      )}
    </PlainButton>
  );
}

/**
 * A video as its tile ({@link MessageVideo}), or, once the main process
 * judged this run that it cannot be played here (`unplayable`), as a card
 * that says so and downloads: "Video · 64 MB · can't play this here".
 */
function PlayableVideo({
  place,
  messageId,
  file,
  box,
}: {
  place: MessagePlace;
  messageId: string;
  file: MessageFileValues;
  box: { readonly width: number; readonly height: number };
}) {
  const { unplayable } = useFileState(place.accountId, file.id);
  const keeper = useFocusKeptOnSwap(unplayable);
  return (
    <div className="contents" {...keeper}>
      {unplayable ? (
        <MessageFileCard
          place={place}
          messageId={messageId}
          file={file}
          icon={VideoIcon}
          detail={`Video · ${formatFileSize(file.size)} · can't play this here`}
        />
      ) : (
        <MessageVideo place={place} messageId={messageId} file={file} box={box} />
      )}
    </div>
  );
}

/**
 * Keeps the focus when a player swaps for its card (`swapped`): the
 * player's controls that held it go, and the focus would fall to the page,
 * where Backspace asks to delete the message. Spread on a wrapper of the
 * two (`display: contents`): it notes the focus inside, and once swapped,
 * with the focus lost, hands it to the card's button, or, for a card with
 * none, to the list's text box or the list (`listTextBox`, `listScroller`).
 */
function useFocusKeptOnSwap(swapped: boolean) {
  const box = useRef<HTMLDivElement>(null);
  const focusInside = useRef(false);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    const here = box.current;
    if (swapped && focusInside.current && (focused === null || focused === document.body)) {
      // A card with no button (the file gone) hands it on as a delete does:
      // to the list's text box, else the list.
      const target =
        here?.querySelector<HTMLElement>("button") ?? listTextBox(here) ?? listScroller(here);
      target?.focus({ preventScroll: true });
    }
  }, [swapped]);
  return {
    ref: box,
    onFocus: () => {
      focusInside.current = true;
    },
    onBlur: (event: FocusEvent<HTMLDivElement>) => {
      // Only a removal (the swap) keeps it as inside: the focus left an
      // element still on the page for somewhere outside, or for nowhere (a
      // press on blank space).
      const left = event.target instanceof Node && event.target.isConnected;
      if (left && !event.currentTarget.contains(event.relatedTarget)) {
        focusInside.current = false;
      }
    },
  };
}

/**
 * A PDF as its tile ({@link MessagePdf}), or, once the reader could not
 * open it this run though it was handed its bytes whole (`unopenable`), as
 * a card that says why and downloads: "PDF · 1.1 MB · locked with a
 * password", "PDF · 1.1 MB · can't open this here". A file the server no
 * longer has (or a download found gone) is the card that says so. The
 * focus on the tile moves to the card's button.
 */
function ReadablePdf({
  place,
  messageId,
  file,
  width,
  authorName,
  sentAt,
}: {
  place: MessagePlace;
  messageId: string;
  file: MessageFileValues;
  width: number;
  authorName: string | null;
  sentAt: string;
}) {
  const { unopenable, unavailable, download } = useFileState(place.accountId, file.id);
  const card = unopenable !== null || unavailable || download?.status === "gone";
  const keeper = useFocusKeptOnSwap(card);
  return (
    // `data-file-id`: the reader, open when the tile turns into a card,
    // gives the focus back to the card through it.
    <div className="contents" data-file-id={file.id} {...keeper}>
      {card ? (
        <MessageFileCard
          place={place}
          messageId={messageId}
          file={file}
          icon={FileTextIcon}
          detail={pdfUnopenableDetail(unopenable ?? "broken", file.size)}
        />
      ) : (
        <MessagePdf
          place={place}
          messageId={messageId}
          file={file}
          width={width}
          authorName={authorName}
          sentAt={sentAt}
        />
      )}
    </div>
  );
}

/**
 * A sound as its row ({@link MessageAudio}), or, once the main process
 * judged this run that it cannot be played here (`unplayable`), as a card
 * that says so and downloads: "Sound · 4.2 MB · can't play this here". A
 * file the server no longer has (or a download found gone) is the card
 * that says so. The focus in the row moves to the card's button.
 */
function PlayableAudio({
  place,
  messageId,
  file,
}: {
  place: MessagePlace;
  messageId: string;
  file: MessageFileValues;
}) {
  const { unplayable, unavailable, download } = useFileState(place.accountId, file.id);
  const card = unplayable || unavailable || download?.status === "gone";
  const keeper = useFocusKeptOnSwap(card);
  return (
    <div className="contents" {...keeper}>
      {card ? (
        <MessageFileCard
          place={place}
          messageId={messageId}
          file={file}
          icon={FileAudioIcon}
          detail={`Sound · ${formatFileSize(file.size)} · can't play this here`}
        />
      ) : (
        <MessageAudio place={place} messageId={messageId} file={file} />
      )}
    </div>
  );
}

/**
 * A file that is not a picture, as a {@link FileCard}: a press saves it to
 * the Downloads folder and shows it in Finder (`downloadMessageFile`).
 * While it downloads, the card says how far, with a thin bar along its
 * bottom; once done, it offers Show in Finder and a press saves another
 * copy; once failed, it says so and a press tries again. A file the server
 * no longer has says so and offers nothing.
 *
 * The card's button is described by the line under its name ("PDF ·
 * 2.4 MB", "Downloading… 40%", "Download failed. Try again"), and a card
 * whose press started the download says once, in its list's polite region
 * ({@link DownloadAnnouncements}), that it was saved or failed.
 */
function MessageFileCard({
  place,
  messageId,
  file,
  icon,
  detail,
}: {
  place: MessagePlace;
  messageId: string;
  file: MessageFileValues;
  /** Its icon, for a file whose kind is known; a page by default. */
  icon?: LucideIcon;
  /** Its line under the name, in place of its type and size (a reason it is only a card). */
  detail?: string;
}) {
  const state = useFileState(place.accountId, file.id);
  const actions = useMessageFileActions();
  const download = state.download;
  const markAsked = useDownloadAnnouncement(download?.status, file.name);
  const save = () => {
    markAsked();
    return actions.download(filePlaceOf(place, messageId, file.id));
  };
  if (state.unavailable || download?.status === "gone") {
    return (
      <FileCard
        name={file.name}
        detail={fileGoneSentence}
        dimmed
        {...(icon === undefined ? {} : { icon })}
      />
    );
  }
  if (download?.status === "downloading") {
    return (
      <DownloadingFileCard
        name={file.name}
        received={download.received}
        size={download.size}
        onPress={save}
        trailing={null}
      />
    );
  }
  if (download?.status === "failed") {
    return <FailedDownloadCard name={file.name} onPress={save} />;
  }
  return (
    <DownloadableFileCard
      name={file.name}
      icon={icon}
      detail={detail ?? fileDetail(file.name, file.size)}
      savedName={download?.status === "done" ? (download.savedName ?? file.name) : undefined}
      onPress={save}
      onShowInFinder={() => actions.showInFinder(place.accountId, file.id)}
    />
  );
}

/**
 * The line under a message copied into a conversation's shared history
 * whose files did not come along: "2 files were not carried over.", in the
 * secondary colour. Nothing for none.
 */
export function FilesNotCarriedOver({ count }: { count: number }) {
  if (count <= 0) {
    return null;
  }
  return (
    <p className="pt-0.5 text-xs/[18px] text-muted-foreground">{filesNotCarriedOverWords(count)}</p>
  );
}

/**
 * A list's one polite region for downloads, after `children` (the list's
 * rows): a card that started a download says there, once, that it was
 * saved or failed (`DownloadAnnouncerContext`). Each saying is a new node,
 * so the same words said twice are read twice; only this region renders
 * for it.
 */
export function DownloadAnnouncements({ children }: { children: ReactNode }) {
  const [announcer] = useState(createDownloadAnnouncer);
  return (
    <DownloadAnnouncerContext value={announcer}>
      {children}
      <DownloadRegion announcer={announcer} />
    </DownloadAnnouncerContext>
  );
}

function DownloadRegion({ announcer }: { announcer: ReturnType<typeof createDownloadAnnouncer> }) {
  const said = useSyncExternalStore(announcer.subscribe, announcer.get);
  // The wrapper is the region's containing block. Without it the region
  // (`sr-only` is absolutely placed) is laid out against an ancestor outside
  // the list's scroller, far below the window, where it makes the whole app
  // shell scrollable and a `scrollIntoView` can push the window up.
  return (
    <div className="relative h-0" data-download-announcements-anchor="">
      <div aria-live="polite" data-download-announcements="" className="sr-only">
        {said.count === 0 ? null : <p key={said.count}>{said.text}</p>}
      </div>
    </div>
  );
}
