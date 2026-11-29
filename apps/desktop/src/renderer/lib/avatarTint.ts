/**
 * The colour behind a person's initial. Each person gets one of six tints
 * (`--avatar-1` to `--avatar-6` in styles.css), chosen from their user id
 * alone, so they have the same colour on every screen and every computer.
 *
 * The class names are written out in full so that Tailwind finds them.
 */
const tints = [
  "bg-avatar-1",
  "bg-avatar-2",
  "bg-avatar-3",
  "bg-avatar-4",
  "bg-avatar-5",
  "bg-avatar-6",
] as const;

/** For someone with no id, such as the author of a message whose account was deleted. */
const noTint = "bg-muted";

/**
 * The background class for the person with `userId`, or a neutral one when
 * there is no id. The tint is FNV-1a (32 bits) over the id's UTF-16 code
 * units, modulo six: cheap, and the same in every run.
 */
export function avatarTint(userId: string | null): string {
  if (userId === null) {
    return noTint;
  }
  let hash = 0x811c9dc5;
  for (let index = 0; index < userId.length; index += 1) {
    hash ^= userId.charCodeAt(index);
    // Math.imul keeps the multiplication in 32 bits; `>>> 0` reads it unsigned.
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return tints[hash % tints.length] ?? noTint;
}
