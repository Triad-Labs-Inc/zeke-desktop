/**
 * The People tab's limits (Settings › Slack › People), for the server,
 * the main process and the window. This file imports nothing, so the
 * window can use it without pulling in Effect.
 */

/** The most people one page holds. */
export const slackPeoplePageSize = 50;

/** The longest search a page takes. */
export const slackPeopleQueryMaxLength = 100;

/** The longest cursor a page takes back; the server's are far shorter. */
export const slackPeopleCursorMaxLength = 1024;
