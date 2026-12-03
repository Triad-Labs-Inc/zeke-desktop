/**
 * The emoji the picker offers (`components/ui/emoji-picker.tsx`), in the
 * shape frimousse takes, from Emojibase's English data
 * (`emojibase-data`, MIT), which the build bundles: nothing is fetched,
 * so the picker works offline and under the Content Security Policy.
 *
 * `loadEmojiData` imports the data on first use, so it is a chunk of its
 * own that the window loads from disk only when a picker first opens.
 *
 * Emoji newer than {@link newestEmojiVersion} are left out: the window
 * draws emoji with the system's font, and an older macOS shows those as
 * empty boxes.
 */

/** The newest Emoji version offered: 15.1, which macOS 14.4 and later draw. */
export const newestEmojiVersion = 15.1;

/** The parts of an Emojibase emoji used here. */
export interface EmojibaseEmoji {
  readonly emoji: string;
  readonly label: string;
  readonly group?: number;
  readonly version: number;
  readonly tags?: ReadonlyArray<string>;
  readonly skins?: ReadonlyArray<{
    readonly emoji: string;
    readonly tone?: number | ReadonlyArray<number>;
  }>;
}

/** The parts of Emojibase's messages used here. */
export interface EmojibaseMessages {
  readonly groups: ReadonlyArray<{
    readonly key: string;
    readonly message: string;
    readonly order: number;
  }>;
  readonly skinTones: ReadonlyArray<{ readonly key: string; readonly message: string }>;
}

type SkinToneKey = "light" | "medium-light" | "medium" | "medium-dark" | "dark";

/** One emoji as the picker takes it. */
export interface PickerEmoji {
  emoji: string;
  category: number;
  label: string;
  version: number;
  tags: string[];
  skins?: Record<SkinToneKey, string>;
}

/** What the picker takes. */
export interface PickerEmojiData {
  locale: string;
  emojis: PickerEmoji[];
  categories: { index: number; label: string }[];
  skinTones: Record<SkinToneKey, string>;
}

const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Each single-tone variant by its tone, when the emoji has all five. */
function skinsOf(emoji: EmojibaseEmoji): Record<SkinToneKey, string> | undefined {
  const ofTone = (tone: number) => emoji.skins?.find((skin) => skin.tone === tone)?.emoji;
  const [light, mediumLight, medium, mediumDark, dark] = [1, 2, 3, 4, 5].map(ofTone);
  if (
    light === undefined ||
    mediumLight === undefined ||
    medium === undefined ||
    mediumDark === undefined ||
    dark === undefined
  ) {
    return undefined;
  }
  return { light, "medium-light": mediumLight, medium, "medium-dark": mediumDark, dark };
}

/**
 * The picker's data from Emojibase's: every emoji that belongs to a group
 * (not the "component" group of bare skin tones and hair styles) and is
 * no newer than {@link newestEmojiVersion}, labels and group names
 * capitalised as frimousse's own loader does.
 */
export function toPickerData(
  emojis: ReadonlyArray<EmojibaseEmoji>,
  messages: EmojibaseMessages,
): PickerEmojiData {
  const groups = messages.groups.filter((group) => group.key !== "component");
  const shownGroups = new Set(groups.map((group) => group.order));
  const toneName = (key: SkinToneKey) =>
    capitalised(messages.skinTones.find((tone) => tone.key === key)?.message ?? key);
  const skinTones = {
    light: toneName("light"),
    "medium-light": toneName("medium-light"),
    medium: toneName("medium"),
    "medium-dark": toneName("medium-dark"),
    dark: toneName("dark"),
  };
  return {
    locale: "en",
    emojis: emojis
      .filter(
        (emoji) =>
          emoji.group !== undefined &&
          shownGroups.has(emoji.group) &&
          emoji.version <= newestEmojiVersion,
      )
      .map((emoji) => {
        const skins = skinsOf(emoji);
        return {
          emoji: emoji.emoji,
          category: emoji.group!,
          label: capitalised(emoji.label),
          version: emoji.version,
          tags: [...(emoji.tags ?? [])],
          ...(skins === undefined ? {} : { skins }),
        };
      }),
    categories: groups.map((group) => ({ index: group.order, label: capitalised(group.message) })),
    skinTones,
  };
}

/**
 * Each emoji's name ("Thumbs up"), its skin tones named as it is, for
 * the buttons drawn outside the picker's list.
 */
export function emojiNames(data: PickerEmojiData): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const emoji of data.emojis) {
    names.set(emoji.emoji, emoji.label);
    for (const toned of Object.values(emoji.skins ?? {})) {
      names.set(toned, emoji.label);
    }
  }
  return names;
}

/** Emojibase's English emoji and messages, as the build bundles them. */
const importEmojibase = () =>
  Promise.all([
    import("emojibase-data/en/data.json"),
    import("emojibase-data/en/messages.json"),
  ]).then(([emojis, messages]) => ({
    emojis: emojis.default as ReadonlyArray<EmojibaseEmoji>,
    messages: messages.default as EmojibaseMessages,
  }));

/**
 * A loader of the picker's data from `importData`, which imports and
 * converts it once per run. A load that fails is not kept, so the next
 * picker opened tries again.
 */
export function makeEmojiDataLoader(
  importData: () => Promise<{
    emojis: ReadonlyArray<EmojibaseEmoji>;
    messages: EmojibaseMessages;
  }>,
): () => Promise<PickerEmojiData> {
  let loaded: Promise<PickerEmojiData> | undefined;
  return () => {
    loaded ??= importData().then(
      ({ emojis, messages }) => toPickerData(emojis, messages),
      (error: unknown) => {
        loaded = undefined;
        throw error;
      },
    );
    return loaded;
  };
}

/** The picker's data (see {@link makeEmojiDataLoader}). */
export const loadEmojiData = makeEmojiDataLoader(importEmojibase);

/** The index of the workspace's custom emoji's category: none of Emojibase's groups. */
export const customEmojiCategory = 1000;

/**
 * `data` with the workspace's custom emoji (`custom`) as the first
 * category, named `custom.label` (the workspace's name): each as `:name:`,
 * its label the name, its tags its names and aliases, so the picker's
 * search (label and tags) finds it by any of them. Without any, `data`
 * as it is.
 */
export function withCustomEmoji(
  data: PickerEmojiData,
  custom: {
    readonly label: string;
    readonly emoji: ReadonlyArray<{
      readonly name: string;
      readonly aliases: ReadonlyArray<string>;
    }>;
  },
): PickerEmojiData {
  if (custom.emoji.length === 0) {
    return data;
  }
  return {
    ...data,
    emojis: [
      ...custom.emoji.map((emoji) => ({
        emoji: `:${emoji.name}:`,
        category: customEmojiCategory,
        label: `:${emoji.name}:`,
        version: 0,
        tags: [emoji.name, ...emoji.aliases],
      })),
      ...data.emojis,
    ],
    categories: [{ index: customEmojiCategory, label: custom.label }, ...data.categories],
  };
}
