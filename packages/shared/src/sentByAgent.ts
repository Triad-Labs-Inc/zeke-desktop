/**
 * Which agent sent a message as a person: the name a message carries beside its author, who
 * stays the person (`Message.sentByAgent`), and the lines that say so. Imports nothing, so the
 * window and the phone use it too.
 */

/** In UTF-16 code units. */
export const agentNameMaxLength = 64;

// Control characters, line breaks, and the marks that turn the direction of the text around them.
// oxlint-disable-next-line no-control-regex -- these are what it refuses
const refused = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

/** Whether `name` has no lone surrogate, which Postgres cannot store (Hermes lacks `isWellFormed`). */
const isStorable = (name: string): boolean => {
  try {
    encodeURIComponent(name);
    return true;
  } catch {
    return false;
  }
};

/** Whether `name` can stand in a message's line: one line of words, with no space around them. */
export const isAgentName = (name: string): boolean =>
  name.length > 0 &&
  name.length <= agentNameMaxLength &&
  name.trim() === name &&
  !refused.test(name) &&
  isStorable(name);

/** Below the message's text in Zeke. */
export const sentByAgentLine = (agent: string): string => `Sent by ${agent}`;

/** Below the message's text in Slack, where nothing else says that it came from Zeke. */
export const slackAgentLine = (agent: string): string => `Sent by ${agent}, from Zeke`;

/** `text` without the line {@link slackAgentLine} put below it, for a text read back from Slack. */
export const withoutSlackAgentLine = (text: string, agent: string): string => {
  const line = slackAgentLine(agent);
  const end = text.trimEnd();
  if (end === line) return "";
  return end.endsWith(`\n${line}`) ? end.slice(0, -line.length - 1) : text;
};
