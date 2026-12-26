import { encodeAny } from "lib0/buffer";
import { digest } from "lib0/hash/sha256";
import * as Y from "yjs";

/**
 * Yjs client ids with a meaning, above the 32 bits Yjs picks its own from,
 * so a merge can tell who wrote a block without anything added to the stored
 * doc. They are ordinary ids to Yjs, which stores any whole number.
 */
const restoreClientsFrom = 2 ** 40;
const repairClientsFrom = 2 ** 41;

/** Lets `ydoc` write as a restore of an earlier state. */
export const writeAsRestore = (ydoc: Y.Doc): void => {
  ydoc.clientID += restoreClientsFrom;
};

export const isRepairClient = (client: number): boolean => client >= repairClientsFrom;

const isRestoreClient = (client: number): boolean =>
  client >= restoreClientsFrom && client < repairClientsFrom;

/** Whether `update` brings `ydoc` something a restore wrote back. */
export const bringsRestoredWords = (ydoc: Y.Doc, update: Uint8Array): boolean =>
  [...Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update))].some(
    ([client, clock]) => isRestoreClient(client) && clock > Y.getState(ydoc.store, client),
  );

/**
 * Lets `write` change `ydoc` as the repair that `what` names in full: what it
 * writes, and where. Two copies of a doc that find the same damage so write
 * the very same Yjs items, which merge into one, not the same words twice.
 */
export const writeRepair = (
  ydoc: Y.Doc,
  what: ReadonlyArray<unknown>,
  write: () => void,
): number => {
  const { clientID } = ydoc;
  let client = 0;
  // The same repair made again, once the first was taken away, is another one.
  for (let time = 0; client === 0 || Y.getState(ydoc.store, client) > 0; time += 1) {
    const hash = digest(encodeAny(JSON.stringify([time, ...what])));
    client = hash.slice(0, 5).reduce((sum, byte) => sum * 256 + byte, 0) + repairClientsFrom;
  }
  ydoc.clientID = client;
  try {
    ydoc.transact(write);
  } finally {
    ydoc.clientID = clientID;
  }
  return client;
};
