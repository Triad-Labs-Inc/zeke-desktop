import type { StudioDocumentAssetRef, StudioDocumentPatchOp } from "@zeke/shared";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { studioMaxDocumentTitleLength } from "@zeke/shared/studioDocumentContracts";

/**
 * Pure helpers for a private prose doc open in Studio
 * (`studio-doc-editor.tsx`): its Yjs state in and out of base64, an
 * image's bytes as a `data:` address, and the ops one save sends. Nothing
 * here reaches beyond this window: a private doc's images are drawn from
 * `data:` addresses only, never fetched.
 */

/** Standard base64 of `bytes`, in chunks so a large state never overflows the call stack. */
export const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
};

export const base64ToBytes = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) {
    bytes[at] = binary.charCodeAt(at);
  }
  return bytes;
};

export const dataUrlOf = (mimeType: string, bytes: Uint8Array): string =>
  `data:${mimeType};base64,${bytesToBase64(bytes)}`;

/** A title as it is saved: one line, single spaces, trimmed, and never longer than Studio keeps. */
export const studioDocTitleOf = (title: string): string =>
  title.replace(/\s+/g, " ").trim().slice(0, studioMaxDocumentTitleLength);

/**
 * The ops of one save: the title when it changed (and is not empty), each
 * image added since the last save, then the whole body, which Main merges
 * into what the file holds by then. Every save is written with the newest
 * prose format, which reads every block the editor can make.
 */
export const studioDocSaveOps = (save: {
  readonly title: string;
  readonly savedTitle: string;
  readonly newAssets: ReadonlyArray<StudioDocumentAssetRef>;
  readonly snapshot: Uint8Array;
}): ReadonlyArray<StudioDocumentPatchOp> => {
  const title = studioDocTitleOf(save.title);
  return [
    ...(title !== "" && title !== studioDocTitleOf(save.savedTitle)
      ? [{ op: "set_title" as const, title }]
      : []),
    ...save.newAssets.map((asset) => ({ op: "upsert_asset" as const, asset })),
    {
      op: "merge_body" as const,
      body: {
        snapshot: bytesToBase64(save.snapshot),
        formatVersion: newestDocFormatVersionOf("doc"),
      },
    },
  ];
};
