import type { GrantableRole } from "@zeke/shared/Server";
import { inviteLifetimeDays } from "@zeke/shared/desktopInvites";
import { escapeHtml } from "../pages.ts";
import { emailLogoPath } from "./emailLogo.ts";

/**
 * Code-rendered HTML and plain-text email for a workspace invite: our mark and
 * name, then the invite, from the Paper page "Email — Branded invites". The
 * mark is the one picture, the same for everyone (`emailLogo.ts`); no remote
 * fonts and no tracking pixels. With pictures blocked, its graphite square
 * and the name still say who writes.
 *
 * Email apps ignore much of CSS: styles are inline, tables place what needs
 * room around it, and only the narrower card on phones is a rule.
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

const aboutZeke = "Zeke is a workspace where people and agents work together.";
const ignoreLine = "If you weren't expecting this invitation, you can ignore this email.";

const ink = "#1f2024";
const quietInk = "#57534e";
/** A table that only places things: Outlook on Windows pads nothing but a table's cells. */
const layout = 'role="presentation" cellpadding="0" cellspacing="0" border="0"';
const quiet = `color:${quietInk};font-size:13px;line-height:20px;`;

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

  const logo = new URL(emailLogoPath, input.link).href;

  const textLines = [
    introLine,
    ...(guestEndLine === null ? [] : ["", guestEndLine]),
    "",
    `Join ${workspace}:`,
    input.link,
    "",
    expiryLine,
    "",
    aboutZeke,
    ignoreLine,
  ];

  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light">',
    `<title>${escapeHtml(subject)}</title>`,
    "<style>@media (max-width:480px){.card{padding:28px 24px !important}}</style>",
    "</head>",
    `<body style="margin:0;padding:40px 16px;background-color:#faf9f7;color:${ink};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:25px;">`,
    '<div style="max-width:520px;margin:0 auto;">',
    `<table ${layout} style="margin:0 0 20px;"><tr>`,
    `<td width="40" height="40" bgcolor="${ink}" style="width:40px;height:40px;border-radius:9px;background-color:${ink};line-height:0;"><img src="${escapeHtml(logo)}" width="40" height="40" alt="" style="display:block;border:0;border-radius:9px;"></td>`,
    `<td style="padding-left:12px;font-size:22px;line-height:28px;font-weight:600;letter-spacing:-0.03em;color:${ink};">Zeke</td>`,
    "</tr></table>",
    `<table ${layout} width="100%" style="border-collapse:separate;"><tr>`,
    '<td class="card" bgcolor="#ffffff" style="background-color:#ffffff;border:1px solid #e7e5e4;border-radius:12px;padding:36px;">',
    `<h1 style="margin:0 0 12px;font-size:24px;line-height:30px;font-weight:600;letter-spacing:-0.02em;color:${ink};">Join ${escapeHtml(workspace)} on Zeke</h1>`,
    `<p style="margin:0;color:${ink};">${escapeHtml(introLine)}</p>`,
    ...(guestEndLine === null
      ? []
      : [`<p style="margin:0;color:${quietInk};">${escapeHtml(guestEndLine)}</p>`]),
    `<table ${layout} style="margin:28px 0;border-collapse:separate;"><tr><td bgcolor="${ink}" style="background-color:${ink};border-radius:8px;mso-padding-alt:12px 24px;"><a href="${escapeHtml(input.link)}" style="display:inline-block;padding:12px 24px;color:#ffffff;text-decoration:none;border-radius:8px;font-size:15px;line-height:22px;font-weight:600;">Join workspace</a></td></tr></table>`,
    `<p style="margin:0 0 4px;${quiet}">${escapeHtml(expiryLine)}</p>`,
    `<p style="margin:0;${quiet}word-break:break-word;">Or open this link: ${escapeHtml(input.link)}</p>`,
    "</td></tr></table>",
    `<p style="margin:20px 0 4px;${quiet}">${escapeHtml(aboutZeke)}</p>`,
    `<p style="margin:0;${quiet}">${escapeHtml(ignoreLine)}</p>`,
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
