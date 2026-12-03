/**
 * The Members and Apps tabs' limits and choices (Settings › Slack), for
 * the server, the main process and the window. This file imports nothing,
 * so the window can use it without pulling in Effect.
 */

/**
 * The people tabs a page lists (`?tab=`, `SlackPeopleTab` in `Slack.ts`):
 * the connected Slack workspace's own full members, or its apps and bots.
 */
export const slackPeopleTabs = ["members", "apps"] as const;

/**
 * The Members tab's filter (`?filter=`, `SlackMembersFilter`), in the
 * order the window offers it: everyone on it, those matched to a member,
 * those with a live invite link made for them and no match, the rest.
 */
export const slackMembersFilters = ["all", "inZeke", "invited", "notInZeke"] as const;

/** The most people one page holds, unless the request asks for more. */
export const slackPeoplePageSize = 50;

/**
 * The most people a page holds when the request asks (`limit`): the
 * main process asks again for every row the tab shows after a change, so
 * the pages loaded with Show more stay. Ten pages; a longer list starts
 * again from there.
 */
export const slackPeopleReloadMaxSize = 500;

/** The longest search a page takes. */
export const slackPeopleQueryMaxLength = 100;

/** The longest cursor a page takes back; the server's are far shorter. */
export const slackPeopleCursorMaxLength = 1024;
