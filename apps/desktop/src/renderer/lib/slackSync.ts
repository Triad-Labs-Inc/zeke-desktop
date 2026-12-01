/**
 * Whether writes in `channel` go to Slack now: it is linked and its Slack
 * side is active (`Channel.slack.synced`; a server before it says nothing,
 * which reads as synced). A conversation never is.
 */
export const isSyncedWithSlack = (
  channel: { readonly slack?: { readonly synced?: boolean } | null } | undefined,
): boolean =>
  channel?.slack !== undefined && channel.slack !== null && channel.slack.synced !== false;
