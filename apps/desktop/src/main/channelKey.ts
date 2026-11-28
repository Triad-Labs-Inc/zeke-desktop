/**
 * The name of one channel as the main process keys it: through one
 * account, in one workspace. Here, beside the other shared pieces, so the
 * local cache (`cache/`) can use it without importing from the feature
 * folders above it.
 */

/** One channel, reached through one account. */
export interface ChannelKey {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly channelId: string;
}

/** Whether two keys name the same channel through the same account. */
export const isSameChannel = (left: ChannelKey, right: ChannelKey) =>
  left.accountId === right.accountId &&
  left.workspaceId === right.workspaceId &&
  left.channelId === right.channelId;
