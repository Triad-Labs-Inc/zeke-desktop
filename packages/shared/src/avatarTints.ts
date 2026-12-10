/**
 * Which of the six avatar tints a person gets, from their id alone, so
 * they have one colour on every screen, on the Mac and on the iPhone.
 * Zeke Desktop maps the index onto `--avatar-1` to `--avatar-6`
 * (`lib/avatarTint.ts`); the iOS app onto the same colours
 * (`lightAvatarTints` and `darkAvatarTints` in `src/theme/tokens.ts`).
 *
 * This file imports nothing, so the desktop window and the iOS app can use
 * it without bundling Effect.
 */

/** How many tints there are. */
export const avatarTintCount = 6;

/**
 * The tint of the person with id `key`, from 0 to 5: FNV-1a (32 bits) over
 * the id's UTF-16 code units, modulo six. Cheap, and the same in every run.
 */
export const avatarTintIndex = (key: string): number => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    // Math.imul keeps the multiplication in 32 bits; `>>> 0` reads it unsigned.
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % avatarTintCount;
};
