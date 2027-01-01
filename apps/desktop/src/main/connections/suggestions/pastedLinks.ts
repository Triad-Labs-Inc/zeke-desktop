import type { DirectoryApp } from "../../../connectionDirectory/directoryApp.ts";

/** A longer message is mostly something pasted, such as a log. */
const maxReadLength = 100_000;
/** In all messages together: main does nothing else while it looks. */
const maxReadInAll = 500_000;

/** Pages about an app, which anyone may link to: "docs.app.com" and "app.com/docs". */
const publicPages = new Set([
  "blog",
  "changelog",
  "community",
  "developer",
  "developers",
  "docs",
  "help",
  "pricing",
  "status",
  "support",
]);

/** Lines the message box quotes are somebody else's words. */
const isQuoted = (line: string): boolean => /^\s*>/u.test(line);

/** A link at the end of a sentence. An expression for it would try again from every dot. */
const withoutPunctuation = (text: string): string => {
  let end = text.length;
  while (end > 0 && ".,;:!?*_".includes(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
};

const leadsTo = (url: URL, place: string): boolean => {
  const slash = place.indexOf("/");
  const host = slash === -1 ? place : place.slice(0, slash);
  const start = slash === -1 ? "" : place.slice(slash);
  const { hostname, pathname } = url;
  return (
    (hostname === host || hostname.endsWith(`.${host}`)) &&
    ![...hostname.slice(0, -host.length).split("."), pathname.split("/")[1] ?? ""].some((name) =>
      publicPages.has(name),
    ) &&
    (start === "" || pathname === start || pathname.startsWith(`${start}/`))
  );
};

/**
 * How many different links to each app's own pages are in `messages`. A link
 * pasted twice counts once.
 */
export const pastedLinks = (
  messages: ReadonlyArray<string>,
  apps: ReadonlyArray<Pick<DirectoryApp, "appId" | "links">>,
): ReadonlyMap<string, number> => {
  const found = new Map<string, Set<string>>();
  let left = maxReadInAll;
  for (const message of messages) {
    const read = message.slice(0, Math.min(maxReadLength, left));
    left -= read.length;
    const own = read
      .split("\n")
      .filter((line) => !isQuoted(line))
      .join("\n");
    for (const [text] of own.matchAll(/https:\/\/[^\s<>()[\]"'`]{4,2000}/gu)) {
      const link = withoutPunctuation(text);
      if (!URL.canParse(link)) {
        continue;
      }
      const url = new URL(link);
      const app = apps.find(({ links }) => links.some((place) => leadsTo(url, place)));
      if (app !== undefined) {
        found.set(app.appId, (found.get(app.appId) ?? new Set()).add(url.href));
      }
    }
  }
  return new Map([...found].map(([appId, links]) => [appId, links.size]));
};
