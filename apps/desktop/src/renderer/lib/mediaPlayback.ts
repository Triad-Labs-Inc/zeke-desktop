import { useSyncExternalStore } from "react";

/**
 * The rules every player in the window shares (a message's video, and
 * its sounds): how a time reads, that one plays at a time across the app,
 * and which files could not be played this run.
 *
 * - One at a time: a player that starts claims playback
 *   ({@link claimPlayback}), which pauses the one playing before it,
 *   wherever it is (the main list, the thread panel). Scrolling keeps it
 *   playing: rows are never unmounted for being out of view. Another
 *   channel unmounts its rows, and a player that unmounts stops.
 * - A file whose first play failed (a kind Chromium cannot decode, such
 *   as a MOV in a codec it lacks, or a file that lies about its kind) is
 *   remembered for the run ({@link markUnplayable}): its tile turns into
 *   a card that says so and downloads, and stays one until Zeke starts
 *   again. Memory only, per account and file.
 */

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

/** A player's `duration` (seconds) in milliseconds, or `null` while it says none. */
export const playerDurationMillis = (seconds: number): number | null =>
  Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null;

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

const unplayable = new Set<string>();
const listeners = new Set<() => void>();

const keyOf = (accountId: string, fileId: string) => `${accountId} ${fileId}`;

/** The file `fileId` read through `accountId` could not be played: a card for the rest of the run. */
export const markUnplayable = (accountId: string, fileId: string) => {
  const key = keyOf(accountId, fileId);
  if (unplayable.has(key)) {
    return;
  }
  unplayable.add(key);
  for (const listener of listeners) {
    listener();
  }
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Whether the file could not be played this run; renders only when that changes. */
export const useUnplayable = (accountId: string, fileId: string): boolean =>
  // The answer itself is the snapshot: a change elsewhere renders no tile whose answer stays.
  useSyncExternalStore(subscribe, () => unplayable.has(keyOf(accountId, fileId)));

/** For tests: forgets every file marked, as a new run would. */
export const forgetUnplayableForTests = () => {
  unplayable.clear();
  playing = null;
};
