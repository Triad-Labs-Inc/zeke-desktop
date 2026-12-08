import { messageMediaUrl } from "@zeke/shared/messageFileUrls";
import { DownloadIcon, FolderOpenIcon, PauseIcon, PlayIcon } from "lucide-react";
import { type KeyboardEvent, useEffect, useEffectEvent, useRef, useState } from "react";
import { percentOf } from "../lib/fileWords.ts";
import {
  claimPlayback,
  formatPlaybackTime,
  mediaNotPlayedWords,
  nextPlaybackSpeed,
  type PlaybackSpeed,
  playbackLine,
  playbackSpeedWord,
  playbackWords,
  playerEvents,
  releasePlayback,
  seekStepMillis,
} from "../lib/mediaPlayback.ts";
import {
  downloadAgainLabel,
  downloadFailedLine,
  downloadingLine,
  filePlaceOf,
  type MessageFileValues,
  type MessagePlace,
  showInFinderLabel,
} from "../lib/messageFiles.ts";
import {
  useDownloadAnnouncement,
  useFileState,
  useMessageFileActions,
} from "../lib/useMessageFiles.ts";
import { cn } from "../lib/utils.ts";
import { PlainButton } from "./ui/button.tsx";
import { SeekBar } from "./ui/seek-bar.tsx";

/**
 * A message's sound, as a row a file card's size (340 by 56, narrower in
 * a narrower column), among the message's cards, in a 1px hairline border
 * on the card colour: a round play button, the file's name with its
 * length at the right ("3:41 / 14:03" once it started; nothing before
 * play when no length is known), a seek bar under them (`SeekBar`'s card
 * tone), then its speed ("1×", "1.5×", "2×", a press steps to the next)
 * and Download at its right end. The speed holds across pause and play,
 * and a speed chosen before play is the one it starts at.
 *
 * Nothing of the sound loads until the person presses play: the `<audio>`
 * mounts then, `preload="none"`, from the main process's
 * `zeke-file://media/…` address, which passes the player's ranges to the
 * server. One plays at a time across the app (`claimPlayback`): a video or
 * another sound that starts pauses it, and so does opening Settings.
 * Scrolling keeps it playing (rows are never unmounted for being out of
 * view); another channel unmounts it, which stops it. The left and right
 * arrows skip five seconds while the focus is anywhere in the row (the
 * seek bar has its own keys).
 *
 * Its download says how it stands where the time shows, in a file card's
 * words ("Downloading… 40%", "Download failed. Try again", whose Download
 * tries again), and is announced in its list's polite region as a card's
 * is. Once saved, Show in Finder takes Download's place; another copy is
 * saved from the message's More › Download.
 *
 * A play that fails (`error`) unmounts the player, which holds no focus,
 * and asks the main process to judge it (`playFailed`): a file it served
 * whole that Chromium could not play turns `unplayable`, and the message
 * shows it as a card that says so (`PlayableAudio` in
 * `message-files.tsx`); one the connection failed says
 * `mediaNotPlayedWords` after its length, and plays again on a press.
 */
export function MessageAudio({
  place,
  messageId,
  file,
}: {
  place: MessagePlace;
  messageId: string;
  file: MessageFileValues;
}) {
  const actions = useMessageFileActions();
  const { download } = useFileState(place.accountId, file.id);
  const markAsked = useDownloadAnnouncement(download?.status, file.name);
  const player = useRef<HTMLAudioElement>(null);
  const [started, setStarted] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [notPlayed, setNotPlayed] = useState(false);
  const [current, setCurrent] = useState(0);
  const [length, setLength] = useState<number | null>(file.media?.durationMillis ?? null);
  const [speed, setSpeed] = useState<PlaybackSpeed>(1);
  // Where a seek made before play starts it.
  const startAt = useRef(0);
  // Each press that mounts the player is an attempt: a judgement of an
  // earlier one that comes back after it says nothing.
  const attempt = useRef(0);
  const filePlace = filePlaceOf(place, messageId, file.id);
  const name = file.name;

  // The row's speed as the player mounts; a later change sets it on the press.
  const takeSpeed = useEffectEvent((audio: HTMLAudioElement) => applySpeed(audio, speed));

  // The player mounts with the first press and plays at once; going away
  // (another channel, the thread closed, a failed play) stops it.
  useEffect(() => {
    const audio = started ? player.current : null;
    if (audio === null) {
      return undefined;
    }
    if (startAt.current > 0) {
      audio.currentTime = startAt.current / 1000;
    }
    // Before play, so a speed chosen before play is the one it starts at.
    takeSpeed(audio);
    claimPlayback(audio);
    audio.play().catch(() => {
      // A refused play leaves it paused, its play button ready; a broken
      // file says so through `error`.
    });
    return () => {
      audio.pause();
      releasePlayback(audio);
    };
  }, [started]);

  const toggle = () => {
    const audio = player.current;
    if (!started || audio === null) {
      attempt.current += 1;
      setNotPlayed(false);
      setStarted(true);
      return;
    }
    if (audio.paused) {
      claimPlayback(audio);
      void audio.play().catch(() => undefined);
    } else {
      audio.pause();
    }
  };

  const seek = (millis: number) => {
    startAt.current = millis;
    setCurrent(millis);
    const audio = player.current;
    if (audio !== null) {
      audio.currentTime = millis / 1000;
    }
  };

  const failed = () => {
    setStarted(false);
    setPlaying(false);
    setCurrent(0);
    startAt.current = 0;
    const failedAttempt = attempt.current;
    void actions.playFailed(place.accountId, file.id).then(() => {
      if (attempt.current === failedAttempt) {
        setNotPlayed(true);
      }
    });
  };

  const save = () => {
    markAsked();
    return actions.download(filePlace);
  };

  const changeSpeed = () => {
    const next = nextPlaybackSpeed(speed);
    setSpeed(next);
    // At once, not a render later: a playing sound speeds up on the press.
    const audio = player.current;
    if (audio !== null) {
      applySpeed(audio, next);
    }
  };

  // The arrows skip while the focus is in the row; the seek bar handles its own.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
      return;
    }
    if (
      length === null ||
      (event.target instanceof Element && event.target.closest("[role=slider]") !== null)
    ) {
      return;
    }
    event.preventDefault();
    const step = event.key === "ArrowLeft" ? -seekStepMillis : seekStepMillis;
    seek(Math.min(length, Math.max(0, current + step)));
  };

  const timeShown =
    started || current > 0
      ? playbackLine(current, length)
      : length === null
        ? null
        : formatPlaybackTime(length);
  const playLine = [timeShown, notPlayed ? mediaNotPlayedWords : null]
    .filter((part) => part !== null)
    .join(" · ");
  const status = download?.status;
  const line =
    status === "downloading"
      ? downloadingLine(percentOf(download?.received ?? 0, download?.size ?? 0))
      : status === "failed"
        ? downloadFailedLine
        : playLine;
  const savedName = status === "done" ? (download?.savedName ?? name) : null;

  return (
    <div
      role="group"
      aria-label={name}
      data-audio-row=""
      onKeyDown={onKeyDown}
      // The row's box is the design's (card fill, radius 8, its padding), not `FileCard`'s.
      className="flex h-14 w-[340px] max-w-full shrink-0 items-center gap-3 rounded-lg border border-border bg-card pr-1.5 pl-2.5"
    >
      <PlainButton
        variant="default"
        size="icon-round"
        aria-label={playing ? `Pause ${name}` : `Play ${name}`}
        title={playing ? `Pause ${name}` : `Play ${name}`}
        className="shrink-0 [&_svg]:size-4"
        onClick={toggle}
      >
        {playing ? (
          <PauseIcon className="fill-current" />
        ) : (
          <PlayIcon className="translate-x-px fill-current" />
        )}
      </PlainButton>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex min-w-0 items-baseline justify-between gap-2">
          <span className="min-w-12 truncate text-[13px]/4 font-medium" title={name}>
            {name}
          </span>
          {line === "" ? null : (
            <span
              data-audio-line=""
              title={line}
              className={cn(
                "min-w-0 truncate text-xs/4 tabular-nums",
                status === "failed" ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {line}
            </span>
          )}
        </div>
        <SeekBar
          tone="card"
          playing={playing}
          currentMillis={current}
          durationMillis={length}
          label={`Seek ${name}`}
          valueText={playbackWords(current, length)}
          stepMillis={seekStepMillis}
          onSeek={seek}
          className="flex-none"
        />
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <PlainButton
          variant="ghost"
          aria-label={`Playback speed ${playbackSpeedWord(speed)}`}
          title="Change playback speed"
          data-audio-speed=""
          className="h-6 min-w-9 rounded-full px-1.5 text-[11px]/4 font-medium text-muted-foreground tabular-nums"
          onClick={changeSpeed}
        >
          {playbackSpeedWord(speed)}
        </PlainButton>
        {savedName !== null ? (
          <PlainButton
            variant="ghost"
            size="icon-sm"
            aria-label={showInFinderLabel(savedName)}
            title={showInFinderLabel(savedName)}
            className="shrink-0 text-muted-foreground"
            onClick={() => void actions.showInFinder(place.accountId, file.id)}
          >
            <FolderOpenIcon />
          </PlainButton>
        ) : (
          <PlainButton
            variant="ghost"
            size="icon-sm"
            aria-label={status === "failed" ? downloadAgainLabel(name) : `Download ${name}`}
            title={status === "failed" ? downloadAgainLabel(name) : `Download ${name}`}
            disabled={status === "downloading"}
            className="shrink-0 text-muted-foreground"
            onClick={() => void save()}
          >
            <DownloadIcon />
          </PlainButton>
        )}
      </div>
      {started ? (
        <audio
          ref={player}
          src={messageMediaUrl(filePlace)}
          preload="none"
          aria-label={name}
          {...playerEvents(setPlaying, setLength)}
          onTimeUpdate={(event) => setCurrent(event.currentTarget.currentTime * 1000)}
          onError={failed}
        />
      ) : null}
    </div>
  );
}

/** `audio` plays at `speed`, and so does a source it loads next. */
function applySpeed(audio: HTMLAudioElement, speed: PlaybackSpeed) {
  audio.defaultPlaybackRate = speed;
  audio.playbackRate = speed;
}
