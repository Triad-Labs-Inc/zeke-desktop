import type { SlackReadMarkKey } from "@zeke/db";

/**
 * The key's own string, for coalescing one batch's read-mark messages.
 * Kept in its own `@zeke/db`-free module so `slackLiveQueue.ts` (imported
 * statically by `Server.ts`) does not pull `@zeke/db` into Worker startup.
 */
export const readMarkKeyString = (key: SlackReadMarkKey) =>
  `${key.workspaceId}:${key.channelId}:${key.userId}`;
