/**
 * The colour of each person in a doc, from their id alone, so their face
 * in the page bar and their cursor in the text always match, on every
 * screen. Imports nothing, so the window and the editor can use it
 * without bundling Effect.
 *
 * Each pair is a strong colour (a face's ring, a caret, and, a step
 * darker, a name flag with white text on it) and a light tint (a face's
 * fill, a selection). In the dark theme a tint would glare, so the window
 * draws the strong colour at low opacity instead (`docPresenceDarkTintPercent`).
 */

export interface DocPresenceColor {
  readonly strong: string;
  readonly tint: string;
}

const green: DocPresenceColor = { strong: "#3F8F6B", tint: "#D9E6DF" };

/** The first two are the Paper file's (Priya's green, Jonah's blue). */
export const docPresenceColors: ReadonlyArray<DocPresenceColor> = [
  green,
  { strong: "#5B6FB5", tint: "#DCE2F0" },
  { strong: "#B8613F", tint: "#F2DFD6" },
  { strong: "#8A5A9E", tint: "#E9DEEE" },
  { strong: "#A27A1E", tint: "#EFE6CF" },
  { strong: "#2F8A8A", tint: "#D5E8E8" },
  { strong: "#B04F6E", tint: "#F1DAE1" },
  { strong: "#56708A", tint: "#DCE3EA" },
];

/** How much of the strong colour a dark-theme tint is, in percent. */
export const docPresenceDarkTintPercent = 30;

/** How much of the strong colour a name flag keeps, the rest black: enough for white text at 4.5:1. */
export const docPresenceFlagPercent = 88;

/** The background of a name flag, as CSS, with white text on it. */
export const docPresenceFlagColor = (color: DocPresenceColor): string =>
  `color-mix(in srgb, ${color.strong} ${docPresenceFlagPercent}%, #000000)`;

/**
 * The colour of the person with id `userId`: FNV-1a (32 bits) over the
 * id's UTF-16 code units, modulo the palette. Cheap, and the same in
 * every run.
 */
export const docPresenceColorOf = (userId: string): DocPresenceColor => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < userId.length; index += 1) {
    hash ^= userId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return docPresenceColors[hash % docPresenceColors.length] ?? green;
};

/** The name a face and a flag show: the person's name, or a calm fallback. */
export const docPresenceName = (name: string): string => name.trim() || "Someone";

/** The first character of a name, as a face shows it. */
export const docPresenceInitial = (name: string): string =>
  Array.from(name)[0]?.toLocaleUpperCase() ?? "?";

/**
 * "Priya is here", "Priya and Jonah are here", "Priya, Jonah and Alex are
 * here", "Priya, Jonah and 3 others are here"; `null` for nobody.
 */
export const docPresenceLabel = (names: ReadonlyArray<string>): string | null => {
  const [first, second, third] = names;
  if (first === undefined) {
    return null;
  }
  if (second === undefined) {
    return `${first} is here`;
  }
  if (third === undefined) {
    return `${first} and ${second} are here`;
  }
  if (names.length === 3) {
    return `${first}, ${second} and ${third} are here`;
  }
  return `${first}, ${second} and ${names.length - 2} others are here`;
};

/** A person in a doc, as the room lists them (`DocPresencePerson`), without importing it. */
interface DocPresencePersonLike {
  readonly userId: string;
  readonly name: string;
}

/** Whether two lists name the same people, in the same order, with the same names. */
export const sameDocPresencePeople = (
  a: ReadonlyArray<DocPresencePersonLike>,
  b: ReadonlyArray<DocPresencePersonLike>,
): boolean =>
  a.length === b.length &&
  a.every((person, index) => person.userId === b[index]?.userId && person.name === b[index]?.name);
