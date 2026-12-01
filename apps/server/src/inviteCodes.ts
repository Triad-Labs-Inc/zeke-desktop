/**
 * What the API (`inviteNotFound` in `Invites.ts`) and the invite page say
 * about a code that is unknown, expired, revoked or used up: one sentence
 * for every case, so nothing tells them apart. The link to share is
 * `invitePageLink` in `@zeke/shared`: the invite page on this server, with
 * the code in the fragment, which a browser never sends to a server. The
 * codes themselves are one-time values (`oneTimeValues.ts`).
 */
export const deadInviteSentence =
  "This invite link is not valid any more. Ask the person who sent it for a new one.";
