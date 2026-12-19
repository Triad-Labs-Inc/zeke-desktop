import type { Doc, DocFolder } from "../src/lib/wire.ts";
import { uuidOf } from "./chatSamples.ts";
import { ada, bram } from "./fakes.ts";

/** Doc `n`'s id. */
export const docIdOf = (n: number) => uuidOf(n, 7);

/** Folder `n`'s id. */
export const folderIdOf = (n: number) => uuidOf(n, 8);

/** A channel's id for the docs samples. */
export const docChannelIdOf = (n: number) => uuidOf(n, 9);

/** Edited `n` minutes before noon on 9 Dec 2026, UTC. */
export const editedAt = (n: number) =>
  new Date(Date.UTC(2026, 11, 9, 12, 0) - n * 60_000).toISOString();

/** A Private doc of Ada's, edited `n` minutes before noon. */
export const docOf = (n: number, change: Partial<Doc> = {}): Doc => ({
  _tag: "Doc",
  kind: "doc",
  spaceId: null,
  id: docIdOf(n),
  title: `Doc ${n}`,
  ownerId: ada.id,
  ownerName: ada.name,
  isOwner: true,
  isShared: false,
  hasPublicLink: false,
  role: "edit",
  folderId: null,
  sharedChannelIds: [],
  sharedChannels: [],
  sharedPeople: [],
  formatVersion: 1,
  createdAt: editedAt(n),
  updatedAt: editedAt(n),
  editedAt: editedAt(n),
  ...change,
});

/** A doc of Bram's shared with Ada directly, with `role`. */
export const bramsDocOf = (n: number, role: Doc["role"] = "edit", change: Partial<Doc> = {}) =>
  docOf(n, {
    ownerId: bram.id,
    ownerName: bram.name,
    isOwner: false,
    isShared: true,
    role,
    sharedPeople: [{ userId: ada.id, name: ada.name, role }],
    ...change,
  });

export const folderOf = (n: number, name: string): DocFolder => ({
  _tag: "DocFolder",
  id: folderIdOf(n),
  name,
  createdAt: editedAt(n),
  updatedAt: editedAt(n),
});
