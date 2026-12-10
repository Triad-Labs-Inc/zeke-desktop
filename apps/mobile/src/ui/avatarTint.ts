/**
 * Which of the six avatar tints (`avatarTints` in `theme/tokens.ts`) a
 * person gets, from their id alone. It is Zeke Desktop's own rule
 * (`apps/desktop/src/renderer/lib/avatarTint.ts`): FNV-1a (32 bits) over the
 * id's UTF-16 code units, modulo six. Keep the two in step, or a teammate's
 * colour differs between the phone and the Mac.
 */
export const avatarTintIndex = (key: string, tintCount: number): number => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    // Math.imul keeps the multiplication in 32 bits; `>>> 0` reads it unsigned.
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % tintCount;
};

/** The tint for `key`, or `null` for someone with none (a deleted author, a workspace). */
export const avatarTintOf = (key: string | null, tints: ReadonlyArray<string>): string | null => {
  if (key === null || tints.length === 0) {
    return null;
  }
  return tints[avatarTintIndex(key, tints.length)] ?? null;
};
