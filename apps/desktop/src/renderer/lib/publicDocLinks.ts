import { windowLocale } from "./days.ts";

const dayFormat = new Intl.DateTimeFormat(windowLocale, { day: "numeric", month: "short" });
const dayYearFormat = new Intl.DateTimeFormat(windowLocale, {
  day: "numeric",
  month: "short",
  year: "numeric",
});

/**
 * Who turned a doc's public link on and when, as Settings › Docs writes
 * it: "Turned on by Maya Chen · 10 Dec", with the year when it is not
 * this year's (in this computer's time zone).
 */
export const turnedOnWords = (name: string, enabledAt: string, now: Date = new Date()) => {
  const day = new Date(enabledAt);
  if (Number.isNaN(day.getTime())) {
    return `Turned on by ${name}`;
  }
  const format = day.getFullYear() === now.getFullYear() ? dayFormat : dayYearFormat;
  return `Turned on by ${name} · ${format.format(day)}`;
};

/** "1 doc can be read by anyone with the link", or "3 docs …". */
export const publicLinkCountWords = (count: number) =>
  `${count === 1 ? "1 doc" : `${count} docs`} can be read by anyone with the link`;

/**
 * What turning the workspace's public links off does to `count` links on,
 * as its confirmation says it; `null` when the list could not be read.
 */
export const turnOffAllWords = (count: number | null) =>
  `This turns off ${count === null ? "any active public links" : count === 1 ? "1 active public link" : `${count} active public links`} right away. Anyone with those addresses will see a 404 page, and turning public links back on later will not bring those addresses back.`;
