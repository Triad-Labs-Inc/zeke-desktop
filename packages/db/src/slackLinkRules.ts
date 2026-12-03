/**
 * Whether a Slack channel may link to an existing Zeke channel, from the
 * facts of both: the one rule a link by hand (`slackLinks.ts`) and
 * auto-sync's "Link to it" (`slackAutoSyncHeld.ts`) check in their write,
 * and that the auto-sync list asks for its `canLink`
 * (`slackAutoSyncRows.ts`). A link takes a named channel, never a
 * conversation; a private Slack channel only a private channel; and with
 * `sameVisibility` (auto-sync's held channels) a public one only a public
 * channel. Whether the person can see the channel, and whether it is in
 * another link, are each write's own checks. Imports nothing.
 */
export const existingLinkRefusal = (input: {
  readonly slackIsPrivate: boolean;
  readonly kind: "channel" | "conversation";
  readonly visibility: "public" | "private";
  readonly sameVisibility: boolean;
}): "not-channel" | "not-private" | "not-public" | null => {
  if (input.kind !== "channel") return "not-channel";
  if (input.slackIsPrivate && input.visibility !== "private") return "not-private";
  if (input.sameVisibility && !input.slackIsPrivate && input.visibility !== "public") {
    return "not-public";
  }
  return null;
};
