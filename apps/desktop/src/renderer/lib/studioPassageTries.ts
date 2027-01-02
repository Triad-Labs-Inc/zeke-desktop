import type { StudioScope } from "@zeke/shared";
import type { StudioPassage } from "./studioQuoteBox.ts";
import type { StudioSendChoice } from "./studioSendPlaces.ts";

/**
 * The passages on their way, or that nobody could say arrived. The server saves one id once, so
 * as long as the same passage goes to the same place with the same id it is never posted twice,
 * also when the dialog was closed in between. Only in memory: after a restart it is a new message.
 */
export interface StudioPassageTry {
  readonly id: string;
  /** What was written with it. The server keeps the first ones it got. */
  readonly words: string;
  readonly isUnsure: boolean;
}

const tries = new Map<string, StudioPassageTry>();

const keyOf = (
  { accountId, workspaceId }: StudioScope,
  { messageId, at, text }: StudioPassage,
  { kind, id, userId }: StudioSendChoice,
): string =>
  JSON.stringify([
    accountId,
    workspaceId,
    messageId,
    at,
    text,
    // Somebody without a direct message has one once a try opened it.
    kind === "channel" || userId === null ? id : `person:${userId}`,
  ]);

export const studioPassageTryOf = (
  scope: StudioScope,
  passage: StudioPassage,
  choice: StudioSendChoice,
): StudioPassageTry | undefined => tries.get(keyOf(scope, passage, choice));

/** Keeps one, or with `null` forgets it once what became of it is known. */
export const keepStudioPassageTry = (
  scope: StudioScope,
  passage: StudioPassage,
  choice: StudioSendChoice,
  kept: StudioPassageTry | null,
): void => {
  const key = keyOf(scope, passage, choice);
  if (kept === null) tries.delete(key);
  else tries.set(key, kept);
};

export const resetStudioPassageTriesForTests = (): void => tries.clear();
