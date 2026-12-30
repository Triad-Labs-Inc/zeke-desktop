/**
 * Which agent sent a message as a person: the name a message carries beside its author, who
 * stays the person (`Message.sentByAgent`), and the lines that say so. Imports nothing, so the
 * window and the phone use it too.
 */

/** In UTF-16 code units. */
export const agentNameMaxLength = 64;

// Control characters, line breaks, and the marks that turn the direction of the text around them.
const refused =
  // oxlint-disable-next-line no-control-regex -- these are what it refuses
  /[\u0000-\u001f\u007f-\u009f\u061c\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

// Zero-width characters and fillers are part of some words and emoji, but are no name alone.
const visible = /(?!\p{Default_Ignorable_Code_Point}|\u2800)[\p{L}\p{N}\p{P}\p{S}]/u;

/** Whether `name` has no lone surrogate, which Postgres cannot store (Hermes lacks `isWellFormed`). */
const isStorable = (name: string): boolean => {
  try {
    encodeURIComponent(name);
    return true;
  } catch {
    return false;
  }
};

/** Whether `name` can stand in a message's line: one line of words to see, with no space around them. */
export const isAgentName = (name: string): boolean =>
  name.length > 0 &&
  name.length <= agentNameMaxLength &&
  name.trim() === name &&
  !refused.test(name) &&
  visible.test(name) &&
  isStorable(name);

/** Below the message's text in Zeke. */
export const sentByAgentLine = (agent: string): string => `Sent by ${agent}`;

/** Below the message's text in Slack, where nothing else says that it came from Zeke. */
export const slackAgentLine = (agent: string): string => `Sent by ${agent}, from Zeke`;
