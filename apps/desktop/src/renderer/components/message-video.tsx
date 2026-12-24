import { formatFileSize } from "@zeke/shared/fileSizes";
import { messageFileUrl, messageMediaUrl } from "@zeke/shared/messageFileUrls";
import {
  FilmIcon,
  MaximizeIcon,
  MinimizeIcon,
  PauseIcon,
  PlayIcon,
  Volume2Icon,
  VolumeXIcon,
} from "lucide-react";
import { type ReactNode, type Ref, useEffect, useRef, useState } from "react";
import {
  claimPlayback,
  controlsHideMillis,
  formatPlaybackTime,
  mediaNotPlayedWords,
  playbackLine,
  playbackWords,
  playerEvents,
  releasePlayback,
  seekStepMillis,
} from "../lib/mediaPlayback.ts";
import { fileTypeWord } from "../lib/fileWords.ts";
import { videoCaptionLineHeight } from "../lib/messageFileLayout.ts";
import {
  fileGoneSentence,
  filePlaceOf,
  type MessageFileValues,
  type MessagePlace,
} from "../lib/messageFiles.ts";
import { useFileState, useMessageFileActions, usePictureTries } from "../lib/useMessageFiles.ts";
import { cn } from "../lib/utils.ts";
import { TileDownload } from "./file-tile.tsx";
import { PlainButton } from "./ui/button.tsx";
import { SeekBar } from "./ui/seek-bar.tsx";

/**
 * A message's video, as a tile in `box` (its own shape: 440 wide alone,
 * 320 sharing a row, at most 280 high; reserved before anything loads, and
 * scaled down whole in a narrower column), radius 10, a 1px hairline
 * border inside its box, with "name · size" under it.
 *
 * Before play it shows its poster (the uploader's app drew it at send
 * time: the file's `preview`) on a dark stage that reads as a frame in
 * both themes, or with none the stage alone with a faint film icon; a
 * pill of its type and size at the top left ("MP4 · 64 MB"), a 56-pixel
 * play button in its middle and its length at the bottom right. Nothing
 * of the video loads until the person presses play: the player mounts
 * then (`preload="none"` until it does), from the main
 * process's `zeke-file://media/…` address, which passes the player's
 * ranges to the server, and takes the focus on its pause button. Playing,
 * a 44-pixel bar along its bottom holds pause, the time, the seek bar, the
 * sound and full screen; it hides after {@link controlsHideMillis} without
 * the pointer, unless the keyboard is in it, and stays dark in both
 * themes. One plays at a time across the app (`claimPlayback`).
 *
 * A play that fails (`error`) goes back to the poster and asks the main
 * process to judge it (`playFailed`): a file it served whole that Chromium
 * could not play turns `unplayable`, and the message shows it as a card
 * that says so ({@link PlayableVideo}); one the connection failed says
 * `mediaNotPlayedWords` in its caption, and plays again on a press.
 * Download is also on the tile, at its top right, on hover or focus.
 */
export function MessageVideo({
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
  const state = useFileState(place.accountId, file.id);
  const actions = useMessageFileActions();
  const [started, setStarted] = useState(false);
  const [notPlayed, setNotPlayed] = useState(false);
  const playButton = useRef<HTMLButtonElement>(null);
  // A play that failed unmounts the player, maybe with the focus in it:
  // the play button that comes back takes it, so it never falls to the page.
  const refocusPlay = useRef(false);
  // Each press of play is an attempt: a judgement of an earlier one that
  // comes back after it says nothing.
  const attempt = useRef(0);
  useEffect(() => {
    if (!started && refocusPlay.current) {
      refocusPlay.current = false;
      playButton.current?.focus();
    }
  }, [started]);
  const posterTries = usePictureTries(state.attempt);
  const filePlace = filePlaceOf(place, messageId, file.id);
  const claimedLength = file.media?.durationMillis ?? null;
  const posterUrl =
    file.hasPreview && !posterTries.failed && !state.tileRefused
      ? posterTries.addressOf(messageFileUrl(filePlace, "preview"))
      : null;

  const failed = () => {
    refocusPlay.current = document.activeElement?.closest("[data-video-player]") != null;
    setStarted(false);
    const failedAttempt = attempt.current;
    void actions.playFailed(place.accountId, file.id).then(() => {
      if (attempt.current === failedAttempt) {
        setNotPlayed(true);
      }
    });
  };

  return (
    <figure className="m-0 flex max-w-full flex-col gap-1" style={{ width: box.width }}>
      <div
        style={{ width: box.width, aspectRatio: `${box.width} / ${box.height}` }}
        data-video-tile=""
        className="group/tile relative max-w-full overflow-hidden rounded-[10px] border border-border bg-reader-stage"
      >
        {state.unavailable ? (
          <div className="absolute inset-0 flex items-center justify-center px-3 text-center text-xs/4 text-white/70">
            {fileGoneSentence}
          </div>
        ) : started ? (
          <VideoPlayer
            name={file.name}
            src={messageMediaUrl(filePlace)}
            poster={posterUrl}
            claimedLength={claimedLength}
            onFailed={failed}
          />
        ) : (
          <PlainButton
            ref={playButton}
            variant="ghost"
            size="inline"
            aria-label={`Play ${file.name}`}
            title={file.name}
            className="absolute inset-0 size-full rounded-[9px] hover:bg-transparent focus-visible:-outline-offset-2"
            onClick={() => {
              attempt.current += 1;
              setNotPlayed(false);
              setStarted(true);
            }}
          >
            {posterUrl !== null ? (
              <img
                src={posterUrl}
                alt=""
                loading="lazy"
                decoding="async"
                draggable={false}
                onError={posterTries.loadFailed}
                className="absolute inset-0 size-full object-cover"
              />
            ) : (
              <FilmIcon
                aria-hidden="true"
                className="absolute bottom-3 left-3 size-5! text-white/45"
              />
            )}
            <span
              aria-hidden="true"
              className="relative flex size-14 items-center justify-center rounded-full bg-video-scrim text-white [&_svg]:size-6!"
            >
              <PlayIcon className="translate-x-px fill-current" />
            </span>
            {claimedLength === null ? null : (
              <span
                aria-hidden="true"
                className="absolute right-2.5 bottom-2.5 rounded-[5px] bg-video-scrim px-1.5 py-0.5 text-xs/4 font-medium text-white tabular-nums"
              >
                {formatPlaybackTime(claimedLength)}
              </span>
            )}
          </PlainButton>
        )}
        {state.unavailable || started ? null : (
          // Outside the play button, whose name says it all: a picture's
          // badge, through which the press goes to the button under it.
          <span
            aria-hidden="true"
            data-video-badge=""
            className="pointer-events-none absolute top-2 left-2 max-w-[calc(100%-3.25rem)] truncate rounded-[5px] bg-video-scrim px-1.5 py-0.5 text-[11px]/4 font-medium text-white tabular-nums"
          >
            {fileTypeWord(file.name)} · {formatFileSize(file.size)}
          </span>
        )}
        {state.unavailable ? null : (
          <TileDownload name={file.name} onDownload={() => void actions.download(filePlace)} />
        )}
      </div>
      <figcaption
        className="truncate text-xs/4 text-muted-foreground"
        style={{ height: videoCaptionLineHeight }}
        title={file.name}
      >
        {file.name} · {formatFileSize(file.size)}
        {notPlayed ? ` · ${mediaNotPlayedWords}` : null}
      </figcaption>
    </figure>
  );
}

/**
 * The video playing in its tile: the `<video>` (no native controls) and
 * its dark bar. Mounted only once the person pressed play, which it does
 * at once, taking the focus from the play button that went with the
 * press; unmounting it (another channel, the thread closed) stops it.
 */
function VideoPlayer({
  name,
  src,
  poster,
  claimedLength,
  onFailed,
}: {
  name: string;
  src: string;
  poster: string | null;
  claimedLength: number | null;
  onFailed: () => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const player = useRef<HTMLVideoElement>(null);
  const toggleButton = useRef<HTMLButtonElement>(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [length, setLength] = useState<number | null>(claimedLength);
  const [muted, setMuted] = useState(false);
  const [fullScreen, setFullScreen] = useState(false);
  const [controlsShown, setControlsShown] = useState(true);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // The controls stay while paused; playing, they go after a moment without the pointer.
  const showControls = () => {
    setControlsShown(true);
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setControlsShown(false), controlsHideMillis);
  };

  useEffect(() => {
    // The play button that was pressed is gone: its place in the page is this.
    toggleButton.current?.focus();
    const video = player.current;
    if (video !== null) {
      claimPlayback(video);
      video.play().catch(() => {
        // A refused autoplay leaves it paused, its play button ready; a
        // broken file says so through `error`.
      });
    }
    return () => {
      clearTimeout(hideTimer.current);
      if (video !== null) {
        video.pause();
        releasePlayback(video);
      }
    };
  }, []);

  useEffect(() => {
    const changed = () => setFullScreen(document.fullscreenElement === frame.current);
    document.addEventListener("fullscreenchange", changed);
    return () => document.removeEventListener("fullscreenchange", changed);
  }, []);

  const toggle = () => {
    const video = player.current;
    if (video === null) {
      return;
    }
    if (video.paused) {
      claimPlayback(video);
      void video.play().catch(() => undefined);
    } else {
      video.pause();
    }
  };

  const seek = (millis: number) => {
    const video = player.current;
    if (video !== null) {
      video.currentTime = millis / 1000;
      setCurrent(millis);
    }
  };

  const toggleFullScreen = () => {
    if (document.fullscreenElement === frame.current) {
      void document.exitFullscreen().catch(() => undefined);
    } else {
      void frame.current?.requestFullscreen().catch(() => undefined);
    }
  };

  const events = playerEvents(setPlaying, setLength);
  const shown = controlsShown || !playing;
  return (
    <div
      ref={frame}
      data-video-player=""
      // A container, so a narrow tile (a portrait video) drops its time from the
      // bar and keeps every control on screen. 16rem is about the narrowest bar
      // that holds the time, four buttons and a usable seek bar.
      className={cn("@container absolute inset-0 bg-black", !shown && "cursor-none")}
      onPointerMove={showControls}
      onKeyDown={showControls}
      onPointerLeave={() => {
        clearTimeout(hideTimer.current);
        setControlsShown(false);
      }}
    >
      <video
        ref={player}
        src={src}
        poster={poster ?? undefined}
        preload="none"
        playsInline
        muted={muted}
        aria-label={name}
        className={cn("size-full", fullScreen ? "object-contain" : "object-cover")}
        onClick={toggle}
        {...events}
        onPlay={(event) => {
          events.onPlay(event);
          showControls();
        }}
        onTimeUpdate={(event) => setCurrent(event.currentTarget.currentTime * 1000)}
        onError={onFailed}
      />
      <div
        data-video-controls=""
        className={cn(
          "absolute inset-x-0 bottom-0 flex h-11 items-center gap-2.5 bg-video-bar px-2.5 text-white transition-opacity duration-200 @max-[16rem]:gap-1.5 @max-[16rem]:px-1.5",
          // The keyboard in the bar keeps it shown: a focus ring never hides with it.
          shown
            ? "opacity-100"
            : "pointer-events-none opacity-0 has-focus-visible:pointer-events-auto has-focus-visible:opacity-100",
        )}
      >
        <ControlButton
          ref={toggleButton}
          label={playing ? `Pause ${name}` : `Play ${name}`}
          onPress={toggle}
        >
          {playing ? <PauseIcon className="fill-current" /> : <PlayIcon className="fill-current" />}
        </ControlButton>
        <span className="shrink-0 text-xs/4 tabular-nums @max-[16rem]:hidden">
          {playbackLine(current, length)}
        </span>
        <SeekBar
          currentMillis={current}
          durationMillis={length}
          label={`Seek ${name}`}
          valueText={playbackWords(current, length)}
          stepMillis={seekStepMillis}
          onSeek={seek}
          className="min-w-8"
        />
        <ControlButton
          label={muted ? "Turn sound on" : "Turn sound off"}
          onPress={() => setMuted((now) => !now)}
        >
          {muted ? <VolumeXIcon /> : <Volume2Icon />}
        </ControlButton>
        <ControlButton
          label={fullScreen ? "Exit full screen" : "Full screen"}
          onPress={toggleFullScreen}
        >
          {fullScreen ? <MinimizeIcon /> : <MaximizeIcon />}
        </ControlButton>
      </div>
    </div>
  );
}

/** One of a video's controls: white on its dark bar, in both themes. */
function ControlButton({
  ref,
  label,
  onPress,
  children,
}: {
  ref?: Ref<HTMLButtonElement>;
  label: string;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <PlainButton
      ref={ref}
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      className="text-white hover:bg-white/15 hover:text-white focus-visible:outline-white"
      onClick={onPress}
    >
      {children}
    </PlainButton>
  );
}
