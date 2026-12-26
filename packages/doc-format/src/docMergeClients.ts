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

/** Whether `update` brings `ydoc` a restore, which writes something even when it only deletes. */
export const bringsRestoredWords = (ydoc: Y.Doc, update: Uint8Array): boolean =>
  [...Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update))].some(
    ([client, clock]) => isRestoreClient(client) && clock > Y.getState(ydoc.store, client),
  );

/** Part of every repair's name: raise it when a repair is to be written another way. */
const repairVersion = 1;

/** Writes a repair until it has its name; no stored doc holds it. */
const unnamedClient = 2 ** 42;

/**
 * Lets `write` change `ydoc` as a repair, whose client id is a hash of the
 * very items it wrote: their content, marks and places, as Yjs stores them.
 * Two copies of a doc that find the same damage so write the same items, which
 * merge into one, and never the same words twice. Two repairs that differ in
 * anything get different ids: Yjs takes an id it knows for an item it has, so
 * one id for two items would leave two copies different for good.
 */
export const writeRepair = (ydoc: Y.Doc, write: () => void): void => {
  const { clientID, store } = ydoc;
  ydoc.clientID = unnamedClient;
  try {
    ydoc.transact(write);
  } finally {
    ydoc.clientID = clientID;
  }
  const items = store.clients.get(unnamedClient);
  if (items === undefined) {
    return;
  }
  const encoder = new Y.UpdateEncoderV1();
  for (const item of items) item.write(encoder, 0);
  const written = encoder.toUint8Array();
  let client = 0;
  // The same repair made again, once the first was taken away, is another one.
  for (let time = 0; client === 0 || Y.getState(store, client) > 0; time += 1) {
    const hash = digest(encodeAny([repairVersion, time, written]));
    client = hash.slice(0, 5).reduce((sum, byte) => sum * 256 + byte, 0) + repairClientsFrom;
  }
  store.clients.delete(unnamedClient);
  store.clients.set(client, items);
  for (const item of items) {
    // What was just written names itself and nothing else does yet.
    for (const id of item instanceof Y.Item
      ? [item.id, item.origin, item.rightOrigin]
      : [item.id]) {
      if (id?.client === unnamedClient) id.client = client;
    }
  }
};
