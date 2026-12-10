import { avatarTintIndex } from "@zeke/shared/avatarTints";
import type { AvatarTints } from "../theme/tokens.ts";

/**
 * The colour behind the initial of the person with id `key`: the same one
 * of six tints Zeke Desktop gives them (`@zeke/shared/avatarTints`), or
 * `null` for someone with no id, such as a deleted author.
 */
export const avatarTintOf = (key: string | null, tints: AvatarTints): string | null =>
  key === null ? null : (tints[avatarTintIndex(key)] ?? null);
