import { formatFileSize } from "@zeke/shared/fileSizes";
import { messageFileUrl, messageMediaUrl } from "@zeke/shared/messageFileUrls";
import {
  DownloadIcon,
  FilmIcon,
  MaximizeIcon,
  MinimizeIcon,
  PauseIcon,
  PlayIcon,
  Volume2Icon,
  VolumeXIcon,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import {
  claimPlayback,
  controlsHideMillis,
  formatPlaybackTime,
  markUnplayable,
  playbackLine,
  playerDurationMillis,
  releasePlayback,
  seekStepMillis,
} from "../lib/mediaPlayback.ts";
import {
  fileGoneSentence,
  filePlaceOf,
  type MessageFileValues,
  type MessagePlace,
  videoCaptionHeight,
} from "../lib/messageFiles.ts";
import { useFileState, useMessageFileActions, usePictureTries } from "../lib/useMessageFiles.ts";
import { cn } from "../lib/utils.ts";
import { PlainButton } from "./ui/button.tsx";
import { SeekBar } from "./ui/seek-bar.tsx";

/**
 * A message's video, as a tile in `box` (its own shape: 440 wide alone,
 * 320 sharing a row, at most 280 high; reserved before anything loads),
 * radius 10, with "name · size" under it.
 *
 * Before play it shows its poster (the uploader's app drew it at send
 * time: the file's `preview`), or with none a quiet grey card with a film
 * icon, a 56-pixel play button in its middle and its length at the bottom
 * right. Nothing of the video loads until the person presses play: the
 * player mounts then (`preload="none"` until it does), from the main
 * process's `zeke-file://media/…` address, which passes the player's
 * ranges to the server. Playing, a 44-pixel bar along its bottom holds
 * pause, the time, the seek bar, the sound and full screen; it hides
 * after {@link controlsHideMillis} without the pointer, and stays dark in
 * both themes. One plays at a time across the app (`claimPlayback`).
 *
 * A play that fails (`error`) marks the file for the run
 * (`markUnplayable`), and the message then shows it as a card that says
 * so and downloads. Download is also on the tile, at its top right, on
 * hover or focus.
 */
export function MessageVideo({
  place,
  messageId,
  file,
  box,
  scales = false,
}: {
  place: MessagePlace;
  messageId: string;
  file: MessageFileValues;
  box: { readonly width: number; readonly height: number };
  /** A message's only tile: scales down whole in a narrower column. */
  scales?: boolean;
}) {
  const state = useFileState(place.accountId, file.id);
  const actions = useMessageFileActions();
  const [started, setStarted] = useState(false);
  const posterTries = usePictureTries(state.attempt);
  const filePlace = filePlaceOf(place, messageId, file.id);
  const size: CSSProperties = scales
    ? { width: box.width, aspectRatio: `${box.width} / ${box.height}` }
    : { width: box.width, height: box.height };
  const claimedLength = file.media?.durationMillis ?? null;
  const posterUrl =
    file.hasPreview && !posterTries.failed && !state.tileRefused
      ? posterTries.addressOf(messageFileUrl(filePlace, "preview"))
      : null;

  if (state.unavailable) {
    return (
      <div
        style={size}
        className="flex max-w-full items-center justify-center rounded-[10px] border bg-secondary px-3 text-center text-xs/4 text-muted-foreground"
      >
        {fileGoneSentence}
      </div>
    );
  }

  return (
    <figure className="m-0 flex max-w-full flex-col gap-1" style={{ width: box.width }}>
      <div
        style={size}
        data-video-tile=""
        className="group/video relative max-w-full overflow-hidden rounded-[10px] bg-secondary"
      >
        {started ? (
          <VideoPlayer
            accountId={place.accountId}
            fileId={file.id}
            name={file.name}
            src={messageMediaUrl(filePlace)}
            poster={posterUrl}
            claimedLength={claimedLength}
          />
        ) : (
          <PlainButton
            variant="ghost"
            aria-label={`Play ${file.name}`}
            title={file.name}
            className="absolute inset-0 size-full rounded-[10px] p-0 hover:bg-transparent focus-visible:-outline-offset-2"
            onClick={() => setStarted(true)}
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
                className="absolute top-3 left-3 size-5! text-muted-foreground"
              />
            )}
            <span
              aria-hidden="true"
              className="relative flex size-14 items-center justify-center rounded-full bg-[rgba(25,24,22,0.72)] text-white [&_svg]:size-6!"
            >
              <PlayIcon className="translate-x-px fill-current" />
            </span>
            {claimedLength === null ? null : (
              <span
                aria-hidden="true"
                className="absolute right-2.5 bottom-2.5 rounded-[5px] bg-[rgba(25,24,22,0.72)] px-1.5 py-0.5 text-xs/4 font-medium text-white tabular-nums"
              >
                {formatPlaybackTime(claimedLength)}
              </span>
            )}
          </PlainButton>
        )}
        <PlainButton
          variant="ghost"
          size="icon-sm"
          aria-label={`Download ${file.name}`}
          title={`Download ${file.name}`}
          className={cn(
            "absolute top-2 right-2 rounded-md bg-[rgba(25,24,22,0.72)] text-white opacity-0 hover:bg-[rgba(25,24,22,0.86)] hover:text-white",
            "group-hover/video:opacity-100 focus-visible:opacity-100",
          )}
          onClick={() => void actions.download(filePlace)}
        >
          <DownloadIcon />
        </PlainButton>
      </div>
      <figcaption
        className="truncate text-xs/4 text-muted-foreground"
        style={{ height: videoCaptionHeight - 4 }}
        title={file.name}
      >
        {file.name} · {formatFileSize(file.size)}
      </figcaption>
    </figure>
  );
}

/**
 * The video playing in its tile: the `<video>` (no native controls) and
 * its dark bar. Mounted only once the person pressed play, which it does
 * at once; unmounting it (another channel, the thread closed) stops it.
 */
function VideoPlayer({
  accountId,
  fileId,
  name,
  src,
  poster,
  claimedLength,
}: {
  accountId: string;
  fileId: string;
  name: string;
  src: string;
  poster: string | null;
  claimedLength: number | null;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const player = useRef<HTMLVideoElement>(null);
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

  const shown = controlsShown || !playing;
  return (
    <div
      ref={frame}
      data-video-player=""
      className={cn("absolute inset-0 bg-black", !shown && "cursor-none")}
      onPointerMove={showControls}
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
        onPlay={(event) => {
          claimPlayback(event.currentTarget);
          setPlaying(true);
          showControls();
        }}
        onPause={(event) => {
          releasePlayback(event.currentTarget);
          setPlaying(false);
        }}
        onEnded={(event) => {
          releasePlayback(event.currentTarget);
          setPlaying(false);
        }}
        onTimeUpdate={(event) => setCurrent(event.currentTarget.currentTime * 1000)}
        onDurationChange={(event) => {
          const said = playerDurationMillis(event.currentTarget.duration);
          if (said !== null) {
            setLength(said);
          }
        }}
        onError={() => markUnplayable(accountId, fileId)}
      />
      <div
        data-video-controls=""
        className={cn(
          "absolute inset-x-0 bottom-0 flex h-11 items-center gap-2.5 bg-[rgba(25,24,22,0.82)] px-2.5 text-white transition-opacity duration-200",
          shown ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      >
        <ControlButton label={playing ? `Pause ${name}` : `Play ${name}`} onPress={toggle}>
          {playing ? <PauseIcon className="fill-current" /> : <PlayIcon className="fill-current" />}
        </ControlButton>
        <span className="shrink-0 text-xs/4 tabular-nums">{playbackLine(current, length)}</span>
        <SeekBar
          tone="video"
          currentMillis={current}
          durationMillis={length}
          label={`Seek ${name}`}
          valueText={playbackLine(current, length).replace(" / ", " of ")}
          stepMillis={seekStepMillis}
          onSeek={seek}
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
  label,
  onPress,
  children,
}: {
  label: string;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <PlainButton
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
