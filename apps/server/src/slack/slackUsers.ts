import type { SlackPersonInput } from "@zeke/db";
import { Option, Schema } from "effect";

/**
 * A Slack user object (`users.list`, `user_change`, `team_join`) read into
 * what Zeke keeps of a person (`slack_people` in `@zeke/db`). Pure: tests
 * call it directly. Field meanings are those of
 * https://docs.slack.dev/reference/objects/user-object:
 *
 * - An app: `is_bot` (or `is_workflow_bot`), with `profile.bot_id` and
 *   `profile.api_app_id`, and Slackbot, for which `is_bot` is false.
 *   `is_app_user` is no app: it says the person authorized the calling app.
 * - Another company: a `team_id` other than the connected Slack
 *   workspace's, `is_stranger`, or `is_external`.
 * - The email (`profile.email`, given only to a token with
 *   `users:read.email`, https://docs.slack.dev/reference/scopes/users.read.email)
 *   is kept, in lower case, only for a person of the connected workspace:
 *   no one else is ever matched. The user object's `is_email_confirmed` is
 *   "Whether the user's email address has been confirmed". An object tells
 *   the email (`emailTold`) only when that flag is `true`, the email is a
 *   present, non-empty address, and whoever read it may see emails; one
 *   Slack marks `false` tells "no usable email" (the stored one goes, and
 *   its match ends). Anything else (no flag, a `null` or empty email, a
 *   token that cannot see emails) says nothing: the stored email and its
 *   match stay. So an object without the flag can never form an email
 *   match: anyone can set an unconfirmed address on their Slack profile.
 * - The picture: `image_72`, else `image_48`, only an `https` address.
 * - A full member (`fullMember`) or Slack guest (`isGuest`) of the Slack
 *   workspace (the Members tab's roster): a multi-channel guest has
 *   `is_restricted`, a single-channel one `is_ultra_restricted` (which Slack
 *   marks restricted too), and an invitee who has not joined yet
 *   `is_invited_user`. Any of them `true` tells "not a full member";
 *   `is_restricted` `false` with none of them `true` tells "a full member".
 *   For `isGuest`, `is_invited_user` `true` tells `false` (unjoined invitees
 *   stay off the roster), `is_restricted` or `is_ultra_restricted` `true`
 *   tells `true`, and `is_restricted` `false` tells `false`. Anything else
 *   (`is_restricted` left out or `null`) says nothing (`null`), so the stored
 *   fact stays, as a missing email does. `users.list`, `users.info` (the
 *   bot's too: the flags need only `users:read`) and the `user_change` and
 *   `team_join` events carry the whole object.
 */

/** Slackbot's fixed id: Slack's own bot, whose `is_bot` is false. */
const slackbotId = "USLACKBOT";

const optionalText = Schema.optional(Schema.NullOr(Schema.String));
const optionalFlag = Schema.optional(Schema.NullOr(Schema.Boolean));

const SlackUser = Schema.Struct({
  id: Schema.String,
  team_id: optionalText,
  name: optionalText,
  real_name: optionalText,
  deleted: optionalFlag,
  is_bot: optionalFlag,
  is_workflow_bot: optionalFlag,
  is_stranger: optionalFlag,
  is_external: optionalFlag,
  is_email_confirmed: optionalFlag,
  is_restricted: optionalFlag,
  is_ultra_restricted: optionalFlag,
  is_invited_user: optionalFlag,
  profile: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        real_name: optionalText,
        display_name: optionalText,
        email: optionalText,
        image_72: optionalText,
        image_48: optionalText,
        bot_id: optionalText,
        api_app_id: optionalText,
        team: optionalText,
      }),
    ),
  ),
});

const decodeUser = Schema.decodeUnknownOption(SlackUser);

/** The longest picture address kept. */
const imageUrlMaxLength = 1024;

/** `text` without its spaces, or `null` when nothing is left. */
const present = (text: string | null | undefined) => {
  const trimmed = text?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
};

/** An `https` picture address, or `null`. */
const httpsImage = (address: string | null | undefined) => {
  const value = present(address);
  if (value === null || value.length > imageUrlMaxLength) {
    return null;
  }
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
};

/** An email as kept for matching: lower case, with an `@`, or `null`. */
const matchingEmail = (email: string | null | undefined) => {
  const value = present(email)?.toLowerCase() ?? null;
  return value !== null && value.includes("@") ? value : null;
};

/** The email Zeke may match on, and whether this object says it at all (see the header). */
const emailOf = (
  user: typeof SlackUser.Type,
  emailsReadable: boolean,
  neverMatched: boolean,
  tellsNoEmail: boolean,
): { readonly email: string | null; readonly emailTold: boolean } => {
  // A read that may never say an email (the bot's): not even "none".
  if (tellsNoEmail) {
    return { email: null, emailTold: false };
  }
  if (neverMatched || user.is_email_confirmed === false) {
    return { email: null, emailTold: true };
  }
  const email =
    emailsReadable && user.is_email_confirmed === true ? matchingEmail(user.profile?.email) : null;
  return email === null ? { email: null, emailTold: false } : { email, emailTold: true };
};

/** Whether the object says they are a full member, `false` that they are not, `null` neither (see the header). */
const fullMemberOf = (user: typeof SlackUser.Type): boolean | null => {
  if (
    user.is_restricted === true ||
    user.is_ultra_restricted === true ||
    user.is_invited_user === true
  ) {
    return false;
  }
  return user.is_restricted === false ? true : null;
};

/** Whether the object says they are a Slack guest, `false` that they are not, `null` neither (see the header). */
const isGuestOf = (user: typeof SlackUser.Type): boolean | null => {
  if (user.is_invited_user === true) {
    return false;
  }
  if (user.is_restricted === true || user.is_ultra_restricted === true) {
    return true;
  }
  return user.is_restricted === false ? false : null;
};

/**
 * What Zeke keeps of the Slack user `value`, for a workspace connected to
 * the Slack team `connectedTeamId`, or `None` for something that is not a
 * Slack user. `emailsReadable`: whether whoever read it could see emails
 * (the read's token has `users:read.email`; an event's object, `true`,
 * since the field's presence says it). `tellsNoEmail`: a read that never
 * says anything of the email (the Zeke Sync bot's, which has no
 * `users:read.email`), not even that there is none, so a stored email and
 * its match stay. The company name is left for the read to fill in.
 */
export const toPersonInput = (
  value: unknown,
  connectedTeamId: string,
  emailsReadable: boolean,
  options: { readonly tellsNoEmail?: boolean } = {},
): Option.Option<SlackPersonInput> =>
  Option.map(decodeUser(value), (user) => {
    const profile = user.profile ?? null;
    const teamId = present(user.team_id) ?? present(profile?.team);
    const isApp = user.is_bot === true || user.is_workflow_bot === true || user.id === slackbotId;
    const isExternal =
      user.is_stranger === true ||
      user.is_external === true ||
      (teamId !== null && teamId !== connectedTeamId);
    const name =
      present(profile?.real_name) ?? present(user.real_name) ?? present(user.name) ?? user.id;
    return {
      slackUserId: user.id,
      slackTeamId: teamId,
      name,
      displayName: present(profile?.display_name),
      imageUrl: httpsImage(profile?.image_72) ?? httpsImage(profile?.image_48),
      ...emailOf(user, emailsReadable, isApp || isExternal, options.tellsNoEmail === true),
      kind: isApp ? "app" : "person",
      botId: present(profile?.bot_id),
      appId: present(profile?.api_app_id),
      isExternal,
      companyName: null,
      deleted: user.deleted === true,
      fullMember: fullMemberOf(user),
      isGuest: isApp ? false : isGuestOf(user),
    };
  });
