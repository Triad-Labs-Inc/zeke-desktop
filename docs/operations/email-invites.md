# Email invites (PostHog Transactional Email)

Workspace owners and admins can send invites by email alongside copyable invite
links. Each recipient receives a single-use 7-day link delivered through
**PostHog Transactional Email** (`POST /api/messaging/send/email/`), isolated
behind `apps/server/src/email/`.

## 1. Verify the sending subdomain (`mail.zeke.so` on Namecheap)

`zeke.so` DNS stays on Namecheap. Use a dedicated sending subdomain such as
`mail.zeke.so`:

1. In PostHog, open **Messaging → Settings → Email domains** (or **Transactional
   email → Domains**) and add `mail.zeke.so`.
2. PostHog provides DNS records (DKIM CNAMEs and SPF/MAIL FROM TXT/MX records).
3. Add those records in Namecheap's **Advanced DNS** panel for `zeke.so`
   (using the subdomain host names PostHog gives, without duplicating
   `.zeke.so`).
4. Wait for PostHog to mark `mail.zeke.so` as verified.
5. Optionally set a default verified sender in PostHog (e.g.
   `Zeke <invites@mail.zeke.so>`), or set `EMAIL_FROM` in Infisical.

## 2. Configure Infisical secrets and settings

Add these keys in Infisical project `zeke-desktop` (environment `prod` for
production, `dev` if you want real sending locally):

| Name                             | Secret? | Required? | Description                                                                                                                                                                                                                                 |
| -------------------------------- | ------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POSTHOG_PROJECT_SECRET_API_KEY` | Yes     | Optional  | PostHog **Project Secret API Key** (`phs_...`) with the **Transactional email: Write** scope. Must not be a project analytics token (`phc_...`). When unset, the server starts cleanly with email invites disabled (`emailEnabled: false`). |
| `POSTHOG_HOST`                   | No      | Optional  | PostHog app host. Defaults to `https://us.posthog.com`. Use `https://eu.posthog.com` for EU projects. Ingestion hosts (`us.i.posthog.com` / `eu.i.posthog.com`) are normalized automatically.                                               |
| `EMAIL_FROM`                     | No      | Optional  | Verified sender header, e.g. `Zeke <invites@mail.zeke.so>`. When omitted, PostHog uses the project's default verified sender.                                                                                                               |

## 3. Local development and tests

- When `POSTHOG_PROJECT_SECRET_API_KEY` is unset (the default in local dev
  unless configured in Infisical `dev`), the server starts cleanly, reports
  `emailEnabled: false` in `GET /api/workspaces/<id>/invites`, and refuses
  email invite endpoints with `409 EmailInvitesDisabled`. Copyable invite links
  continue working normally.
- Automated tests never send real emails: `apps/server/test/fakeEmail.ts`
  provides an in-memory `Email` service, and `apps/server/test/email.test.ts`
  verifies the PostHog HTTP payload and error handling against an injected
  `fetch`.

## 4. Security and privacy invariants

- **No content retention or link rewriting:** Every invite email is sent with
  `template_key: "workspace-invite"`, `sensitive: true`, and
  `tracking: { opens: false, clicks: false }`. PostHog stores no copy of the
  email body/subject and never rewrites one-time invite URLs through
  click-tracking redirects.
- **One picture, the same for everyone:** the logo is a PNG our own Worker
  serves (`emailLogo.ts`), because Gmail drops inline ones. Its address is the
  same in every email and holds no recipient and no invite code: keep it that
  way. A mail app that fetches it directly, rather than through a proxy, still
  shows the Worker its IP address and the time, as any picture does.
- **Deterministic idempotency:** Each send passes
  `Idempotency-Key: workspace-invite-<invite.id>`, derived from the invite's
  Postgres row ID. A manual **Resend** creates a new invite row ID (and revokes
  the old row atomically), so it gets a fresh idempotency key and immediately
  invalidates the old link.
- **Single-use, Google-email-independent:** Each email invite works once and
  expires in 7 days. The recipient's Google account email does not need to
  match the invited address; the email only delivers the link.
- **Cleanup on failure and rate limits:** Each workspace has a durable 1-hour
  email invite budget persisted in its room's Durable Object storage
  (`emailInviteLimit` in `windowLimits.ts`), backed by a durable cross-workspace
  per-user hourly cap in Postgres (`emailInvitesPerUserWindow`). If PostHog
  fails to send an email (or the request is interrupted mid-batch), the freshly
  created invite row is immediately revoked so no phantom live invite remains.
