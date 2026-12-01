import { readSignInLink, type SignInCodeContents } from "./accounts/signInCode.ts";
import { readInviteLink } from "./invites/inviteCode.ts";
import { readSlackLink, type SlackFinishCode } from "./slack/slackCode.ts";

/**
 * The three kinds of link the operating system hands the app, for
 * `appLinks.ts`, as plain functions that tests can call:
 *
 * - `<scheme>://auth/callback#token=<code>`, from the sign-in page;
 * - `<scheme>://invite#code=<code>`, from the invite page;
 * - `<scheme>://slack#code=<code>&attempt=<id>`, from the server's Slack page.
 *
 * Anything else is not ours and is ignored.
 */
export type AppLink =
  | { readonly kind: "sign-in"; readonly code: SignInCodeContents }
  | { readonly kind: "invite"; readonly code: string }
  | { readonly kind: "slack"; readonly code: SlackFinishCode };

/** What a link for `scheme` carries, or `undefined` when it is not one of ours. */
export const readAppLink = (link: string, scheme: string): AppLink | undefined => {
  const signInCode = readSignInLink(link, scheme);
  if (signInCode !== undefined) {
    return { kind: "sign-in", code: signInCode };
  }
  const inviteCode = readInviteLink(link, scheme);
  if (inviteCode !== undefined) {
    return { kind: "invite", code: inviteCode };
  }
  const slackCode = readSlackLink(link, scheme);
  if (slackCode !== undefined) {
    return { kind: "slack", code: slackCode };
  }
  return undefined;
};

/**
 * The first of our links in a command line. On Windows and Linux the
 * operating system starts the app again with the link as one of its
 * arguments.
 */
export const findAppLink = (
  commandLine: ReadonlyArray<string>,
  scheme: string,
): AppLink | undefined => {
  for (const argument of commandLine) {
    const link = readAppLink(argument, scheme);
    if (link !== undefined) {
      return link;
    }
  }
  return undefined;
};
