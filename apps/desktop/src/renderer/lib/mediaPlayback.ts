import { maxMediaDurationMillis } from "@zeke/shared/messageFileRules";
import type { SyntheticEvent } from "react";

/**
 * The rules every player in the window shares: how a time reads, and that
 * one plays at a time across the app.
 *
 * - One at a time: a player that starts claims playback
 *   ({@link claimPlayback}), which pauses the one playing before it,
 *   wherever it is (the main list, the thread panel). Scrolling keeps it
 *   playing: rows are never unmounted for being out of view. Another
 *   channel unmounts its rows, and a player that unmounts stops. Settings
 *   covers the main column without unmounting it, so opening Settings
 *   pauses whatever plays ({@link pausePlayback}).
 * - A play that fails is judged by the main process, which alone knows
 *   whether it served the bytes (`mediaPlayFailed`, and `unplayable` in
 *   the files view): a file Chromium could not decode turns into a card
 *   for the run; a play the connection failed shows the poster, or the
 *   sound's row, again, saying {@link mediaNotPlayedWords}.
 */

/** What a video's caption or a sound's row adds after a play that failed for the connection. */
export const mediaNotPlayedWords = "couldn't play, try again";

/** "0:42", "12:04", "1:02:04": a time in whole seconds, as a player shows it. */
export const formatPlaybackTime = (millis: number): string => {
  const seconds = Math.max(0, Math.floor(millis / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = String(seconds % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
};

/** "0:42 / 2:04", or the time alone while the length is not known. */
export const playbackLine = (currentMillis: number, durationMillis: number | null): string =>
  durationMillis === null
    ? formatPlaybackTime(currentMillis)
    : `${formatPlaybackTime(currentMillis)} / ${formatPlaybackTime(durationMillis)}`;

/** The same in words, for a seek bar's value: "0:42 of 2:04". */
export const playbackWords = (currentMillis: number, durationMillis: number | null): string =>
  durationMillis === null
    ? formatPlaybackTime(currentMillis)
    : `${formatPlaybackTime(currentMillis)} of ${formatPlaybackTime(durationMillis)}`;

/**
 * A player's `duration` (seconds) in whole milliseconds, or `null` while
 * it says none it can (not yet known, a stream's infinity, or past
 * `maxMediaDurationMillis`, the most an upload may claim).
 */
export const playerDurationMillis = (seconds: number): number | null => {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  const millis = Math.max(1, Math.round(seconds * 1000));
  return millis <= maxMediaDurationMillis ? millis : null;
};

/** The speeds a sound's row plays at, in the order its speed button steps through them. */
export const playbackSpeeds = [1, 1.5, 2] as const;

export type PlaybackSpeed = (typeof playbackSpeeds)[number];

/** The speed after `speed` on a press of the speed button: 1, 1.5, 2, then 1 again. */
export const nextPlaybackSpeed = (speed: PlaybackSpeed): PlaybackSpeed =>
  playbackSpeeds[(playbackSpeeds.indexOf(speed) + 1) % playbackSpeeds.length]!;

/** A speed as its button shows it: "1×", "1.5×", "2×". */
export const playbackSpeedWord = (speed: PlaybackSpeed): string => `${speed}×`;

/** How far the arrow keys move a player: 5 seconds. */
export const seekStepMillis = 5000;

/** How long a playing video's controls stay without the pointer moving. */
export const controlsHideMillis = 2000;

let playing: HTMLMediaElement | null = null;

/** `player` started: the one playing before it, anywhere in the window, pauses. */
export const claimPlayback = (player: HTMLMediaElement) => {
  if (playing !== null && playing !== player && !playing.paused) {
    playing.pause();
  }
  playing = player;
};

/** `player` paused, ended or went away: it no longer holds playback. */
export const releasePlayback = (player: HTMLMediaElement) => {
  if (playing === player) {
    playing = null;
  }
};

/** Pauses the player that holds playback, wherever it is (Settings opened over it). */
export const pausePlayback = () => {
  if (playing !== null && !playing.paused) {
    playing.pause();
  }
};

/**
 * The four event props every player shares: it claims playback when it
 * plays and releases it when it pauses or ends, telling `onPlaying`; and
 * its length, once its `duration` says one ({@link playerDurationMillis}),
 * goes to `onLength`.
 */
export const playerEvents = (
  onPlaying: (playing: boolean) => void,
  onLength: (millis: number) => void,
) => ({
  onPlay: (event: SyntheticEvent<HTMLMediaElement>) => {
    claimPlayback(event.currentTarget);
    onPlaying(true);
  },
  onPause: (event: SyntheticEvent<HTMLMediaElement>) => {
    releasePlayback(event.currentTarget);
    onPlaying(false);
  },
  onEnded: (event: SyntheticEvent<HTMLMediaElement>) => {
    releasePlayback(event.currentTarget);
    onPlaying(false);
  },
  onDurationChange: (event: SyntheticEvent<HTMLMediaElement>) => {
    const said = playerDurationMillis(event.currentTarget.duration);
    if (said !== null) {
      onLength(said);
    }
  },
});

/** For tests: no player holds playback, as in a new run. */
export const forgetPlaybackForTests = () => {
  playing = null;
};
