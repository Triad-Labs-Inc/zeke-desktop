import type { GrantableRole } from "@zeke/shared";
import { inviteLifetimeDays } from "@zeke/shared/desktopInvites";
import { escapeHtml } from "../pages.ts";

/**
 * Code-rendered HTML and plain-text email for a workspace invite.
 * Quiet, minimal, no external images, no remote fonts, and no tracking pixels.
 */

export const workspaceInviteTemplateKey = "workspace-invite";

/** Deterministic PostHog idempotency key derived from the invite DB row ID. */
export const workspaceInviteIdempotencyKey = (inviteId: string) =>
  `${workspaceInviteTemplateKey}-${inviteId}`;

const roleArticleAndName: Readonly<Record<GrantableRole, string>> = {
  member: "a member",
  guest: "a guest",
  admin: "an admin",
};

/** Strips CR/LF and control characters for email header safety. */
const singleLine = (value: string) =>
  value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .trim();

const formatUtcDate = (date: Date) =>
  new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);

export interface InviteEmailInput {
  readonly workspaceName: string;
  readonly inviterName: string | null;
  readonly role: GrantableRole;
  readonly guestAccessEndsAt: Date | null;
  readonly link: string;
}

export interface RenderedInviteEmail {
  readonly templateKey: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

/** Renders the subject, quiet HTML body, and plain-text body for a workspace invite email. */
export const renderInviteEmail = (input: InviteEmailInput): RenderedInviteEmail => {
  const workspace = singleLine(input.workspaceName);
  const inviter = input.inviterName === null ? "" : singleLine(input.inviterName);
  const rolePhrase = roleArticleAndName[input.role];
  const subject = `You're invited to ${workspace} on Zeke`;

  const introLine =
    inviter !== ""
      ? `${inviter} invited you to join ${workspace} on Zeke as ${rolePhrase}.`
      : `You've been invited to join ${workspace} on Zeke as ${rolePhrase}.`;

  const guestEndLine =
    input.guestAccessEndsAt === null
      ? null
      : `Guest access ends ${formatUtcDate(input.guestAccessEndsAt)} (UTC).`;

  const expiryLine = `This link works once and expires in ${inviteLifetimeDays} days.`;

  const textLines = [
    introLine,
    ...(guestEndLine === null ? [] : ["", guestEndLine]),
    "",
    `Join ${workspace}:`,
    input.link,
    "",
    expiryLine,
    "If you weren't expecting this invitation, you can ignore this email.",
  ];

  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(subject)}</title>`,
    "</head>",
    "<body style=\"margin:0;padding:32px 16px;background-color:#faf9f7;color:#1c1917;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;\">",
    '<div style="max-width:480px;margin:0 auto;background-color:#ffffff;border:1px solid #e7e5e4;border-radius:8px;padding:32px;">',
    `<h1 style="margin:0 0 16px;font-size:18px;line-height:1.35;font-weight:600;color:#1c1917;">Join ${escapeHtml(workspace)} on Zeke</h1>`,
    `<p style="margin:0 0 16px;color:#292524;">${escapeHtml(introLine)}</p>`,
    ...(guestEndLine === null
      ? []
      : [
          `<p style="margin:0 0 16px;color:#57534e;font-size:14px;">${escapeHtml(guestEndLine)}</p>`,
        ]),
    `<p style="margin:24px 0;"><a href="${escapeHtml(input.link)}" style="display:inline-block;padding:10px 18px;background-color:#1c1917;color:#ffffff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:500;">Join workspace</a></p>`,
    `<p style="margin:0 0 12px;color:#57534e;font-size:13px;">${escapeHtml(expiryLine)}</p>`,
    `<p style="margin:0 0 16px;color:#78716c;font-size:12px;word-break:break-all;">Or open this link: ${escapeHtml(input.link)}</p>`,
    '<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #f5f5f4;color:#78716c;font-size:12px;">If you weren\'t expecting this invitation, you can ignore this email.</p>',
    "</div>",
    "</body>",
    "</html>",
  ].join("");

  return {
    templateKey: workspaceInviteTemplateKey,
    subject,
    html,
    text: textLines.join("\n"),
  };
};
