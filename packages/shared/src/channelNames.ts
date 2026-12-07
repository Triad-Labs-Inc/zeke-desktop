/**
 * The rules for a channel name, in a file that imports nothing, so the
 * desktop window can check a name as people type it without bundling
 * Effect. `Channels.ts` builds the `ChannelName` Schema from the same
 * values, and the server decodes every name it receives with that Schema.
 *
 * A channel name is lowercase ASCII letters, digits, `-` and `_`, starts
 * with a letter or a digit, and is 1 to {@link channelNameMaxLength}
 * characters long. Nothing is trimmed or lowercased on the server: a name
 * of any other shape is refused, and the window turns what people type into
 * this shape first.
 */

/** The longest channel name. Every allowed character is one code unit. */
export const channelNameMaxLength = 80;

/**
 * The characters a channel name may hold: see the top of this file. The
 * length is checked separately, so the pattern says nothing about it. Use
 * `channelNamePattern.source` for an HTML `pattern` attribute.
 */
export const channelNamePattern = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * The rule in one sentence, for people: the window shows it under the name
 * field, and the main process as its notice when the server refuses a name.
 */
export const channelNameRule = `A channel name needs 1 to ${channelNameMaxLength} lowercase letters, numbers, hyphens or underscores, and starts with a letter or number.`;

/** Whether `name` is a valid channel name, exactly as the server checks it. */
export const isChannelName = (name: string) =>
  name.length >= 1 && name.length <= channelNameMaxLength && channelNamePattern.test(name);

/**
 * The name of the channel every workspace has, which every owner, admin and
 * member is in. It is created with the workspace and cannot be renamed, so
 * no other channel can take its name.
 */
export const generalChannelName = "general";

/**
 * A channel's name with its mark and a space after it, as the product
 * writes it inside a sentence: "# design" ("Everyone in # design" in the
 * mention picker, "Grace in # design" in a desktop notification's title).
 * Elsewhere the window writes "#design" (`placeName`).
 */
export const spacedChannelName = (channelName: string) => `# ${channelName}`;

/**
 * A channel name made from a Slack channel's, for a channel created to
 * link it: lower case, every other character a hyphen, starting with a
 * letter or digit, within the length. Slack's own names already have
 * this shape. "slack-channel" when nothing of it fits.
 */
export const channelNameFromSlack = (slackName: string) => {
  const shaped = slackName
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, channelNameMaxLength);
  return isChannelName(shaped) ? shaped : "slack-channel";
};

/**
 * The longest channel description, counted as JavaScript string length
 * after the spaces around it are trimmed. The `channels` CHECK in
 * `packages/db/src/schema.ts` holds the same number; change both together.
 */
export const channelDescriptionMaxLength = 250;

/**
 * A channel description as it is saved: the spaces around it trimmed, and
 * `null` for nothing at all (left out, blank, or only spaces). The server
 * applies it to every description it receives; the window uses it to
 * count what is left as people type.
 */
export const normalizeChannelDescription = (raw: string | null | undefined): string | null => {
  const trimmed = raw?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
};
