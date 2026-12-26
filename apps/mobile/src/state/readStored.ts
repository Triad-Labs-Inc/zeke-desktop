import type { SetTimer } from "../lib/liveRoom.ts";

/** How long after the phone's store could not be read it is asked again. */
export const readAgainMillis = 2000;

/**
 * Reads the phone's store until it answers: a read that failed says nothing
 * of what is there. `undefined` once nobody waits for it (`isWanted`).
 */
export const readStored = async <A>(
  read: () => Promise<A>,
  setTimer: SetTimer,
  isWanted: () => boolean,
): Promise<A | undefined> => {
  while (isWanted()) {
    try {
      return await read();
    } catch {
      await new Promise<void>((resolve) => {
        setTimer(resolve, readAgainMillis);
      });
    }
  }
  return undefined;
};
