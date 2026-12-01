/**
 * Text Slack gives for a name (a person's, an app's, a channel's) as a row
 * keeps it: no NUL (Postgres refuses it in `text`), trimmed, and at most
 * `max` characters, counted by code point so a cut never splits a
 * surrogate pair. Internal to `@zeke/db`.
 */
export const cleanSlackText = (text: string, max: number) =>
  Array.from(text.replaceAll("\u0000", "").trim()).slice(0, max).join("");
