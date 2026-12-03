import type { CustomEmojiViewEncoded } from "@zeke/shared";
import { customEmojiPictureUrl } from "@zeke/shared/customEmojiPictures";
import { isCustomEmojiName } from "@zeke/shared/customEmojiNames";
import { createContext, useContext } from "react";

/**
 * Custom emoji in the window, as pure functions and one context: where a
 * message's text writes one (`:name:`), and the workspace's emoji as the
 * leaves that draw them read them. The main process keeps the list
 * (`customEmoji/` there); the window never holds an image or a token, only
 * the `zeke-file:` address of an emoji's id (`customEmojiPictureUrl`).
 *
 * Messages and reactions keep an emoji's name, never its image, so a name
 * the workspace does not have (yet, or any more) shows as its name.
 */

/** One of the workspace's emoji, as the window draws it. */
export interface ShownCustomEmoji {
  readonly id: string;
  readonly name: string;
  readonly aliases: ReadonlyArray<string>;
  readonly animated: boolean;
  /** Its image through the app's scheme. */
  readonly url: string;
}

/** The selected workspace's emoji, as the leaves that draw `:name:` read them. */
export interface CustomEmojiSet {
  /**
   * Whether the list was answered for this workspace: until then a name
   * shows as typed, not as a name the workspace does not have.
   */
  readonly known: boolean;
  /** Every emoji, newest first. */
  readonly emoji: ReadonlyArray<ShownCustomEmoji>;
  /** Each emoji by every name it has, its aliases included. */
  readonly byName: ReadonlyMap<string, ShownCustomEmoji>;
  /** The picker's name for their section: the workspace's name. */
  readonly label: string;
}

/** The section's name while the workspace's is not known. */
export const customEmojiDefaultLabel = "This workspace";

export const noCustomEmoji: CustomEmojiSet = {
  known: false,
  emoji: [],
  byName: new Map(),
  label: customEmojiDefaultLabel,
};

/** The set from its parts: the workspace, whether it is known, and its emoji. */
const setOf = (
  accountId: string,
  workspaceId: string,
  known: boolean,
  list: ReadonlyArray<Omit<ShownCustomEmoji, "url">>,
  label: string,
): CustomEmojiSet => {
  const emoji = list.map((one): ShownCustomEmoji => ({
    id: one.id,
    name: one.name,
    aliases: one.aliases,
    animated: one.animated,
    url: customEmojiPictureUrl({ accountId, workspaceId, emojiId: one.id }),
  }));
  const byName = new Map<string, ShownCustomEmoji>();
  for (const one of emoji) {
    byName.set(one.name, one);
  }
  // An alias never hides another emoji's own name.
  for (const one of emoji) {
    for (const alias of one.aliases) {
      if (!byName.has(alias)) {
        byName.set(alias, one);
      }
    }
  }
  return { known, emoji, byName, label };
};

/**
 * One string that changes exactly when what the set draws does (the
 * workspace, whether it is known, each emoji's id, names and motion), so
 * the context keeps its identity across views that change nothing of it
 * (`useCustomEmoji`).
 */
export const customEmojiSetKeyOf = (
  view: CustomEmojiViewEncoded | undefined,
  label: string = customEmojiDefaultLabel,
): string => {
  const workspace = view?.workspace;
  if (workspace === null || workspace === undefined) {
    return "";
  }
  return JSON.stringify([
    label,
    workspace.accountId,
    workspace.workspaceId,
    workspace.status === "loaded" || workspace.emoji.length > 0,
    workspace.emoji.map((one) => [one.id, one.name, one.aliases, one.animated]),
  ]);
};

/** The set the custom emoji view holds, its section named `label` (the workspace's name). */
export const customEmojiSetOf = (
  view: CustomEmojiViewEncoded | undefined,
  label: string = customEmojiDefaultLabel,
): CustomEmojiSet => {
  const workspace = view?.workspace;
  if (workspace === null || workspace === undefined) {
    return noCustomEmoji;
  }
  return setOf(
    workspace.accountId,
    workspace.workspaceId,
    workspace.status === "loaded" || workspace.emoji.length > 0,
    workspace.emoji,
    label,
  );
};

/**
 * The selected workspace's emoji, for the leaves that draw a `:name:`
 * (`custom-emoji.tsx`): never a row, so a list change renders those
 * leaves alone.
 */
export const CustomEmojiContext = createContext<CustomEmojiSet>(noCustomEmoji);

export const useCustomEmojiSet = (): CustomEmojiSet => useContext(CustomEmojiContext);

/** A piece of text: plain, or a `:name:` that may be a custom emoji. */
export type EmojiTextPiece = string | { readonly name: string };

const candidate = /:([a-z0-9_-]{1,30}):/;

const isWordCharacter = (character: string | undefined) =>
  character !== undefined && /[\p{L}\p{N}]/u.test(character);

/**
 * `text` (a text piece of a message, outside code) cut where it writes a
 * custom emoji's name: `:name:` with a name a custom emoji may have
 * (`isCustomEmojiName`: never a standard emoji's, so `:smile:` stays as
 * typed), not touching a letter or digit on either side (so `10:30:45`
 * and `re:fix:` stay text). Whether the workspace has that emoji is the
 * leaf's to say, at render.
 */
export const emojiTextPieces = (text: string): ReadonlyArray<EmojiTextPiece> => {
  if (!text.includes(":")) {
    return [text];
  }
  const pieces: EmojiTextPiece[] = [];
  let from = 0;
  // Its own regular expression, so `lastIndex` is this call's alone.
  const finder = new RegExp(candidate.source, "g");
  for (let match = finder.exec(text); match !== null; match = finder.exec(text)) {
    const at = match.index;
    const end = at + match[0].length;
    const name = match[1] ?? "";
    if (!isCustomEmojiName(name) || isWordCharacter(text[at - 1]) || isWordCharacter(text[end])) {
      // Its closing colon may open the next one: in `:a:b:`, `:b:`.
      finder.lastIndex = end - 1;
      continue;
    }
    if (at > from) {
      pieces.push(text.slice(from, at));
    }
    pieces.push({ name });
    from = end;
  }
  if (from === 0) {
    return [text];
  }
  if (from < text.length) {
    pieces.push(text.slice(from));
  }
  return pieces;
};

/** The tooltip of a `:name:` the workspace has no emoji for. */
export const unknownCustomEmojiTip = "A custom emoji this workspace doesn't have";
