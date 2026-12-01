/**
 * The People tab's limits (Settings › Slack › People), for the server,
 * the main process and the window. This file imports nothing, so the
 * window can use it without pulling in Effect.
 */

/** The most people one page holds, unless the request asks for more. */
export const slackPeoplePageSize = 50;

/**
 * The most people a first page holds when the request asks (`limit`): the
 * main process asks again for every row the tab shows after a change, so
 * the pages loaded with Show more stay. Ten pages; a longer list starts
 * again from there.
 */
export const slackPeopleReloadMaxSize = 500;

/** The longest search a page takes. */
export const slackPeopleQueryMaxLength = 100;

/** The longest cursor a page takes back; the server's are far shorter. */
export const slackPeopleCursorMaxLength = 1024;
