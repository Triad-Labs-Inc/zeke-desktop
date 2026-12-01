# Running the Slack bridge

What an operator needs to know about the Slack bridge on a server. Creating
the Slack app and giving the server its secrets is
[slack-app.md](slack-app.md); a development address of your own is
[dev-tunnel.md](dev-tunnel.md).

## What runs

- **Connecting.** An owner or admin presses Connect Slack in Settings ›
  Slack. Slack sends the browser back to `/api/slack/oauth/callback`,
  which holds the result for ten minutes and shows a one-time code; the
  person's own app finishes with it (or the person pastes the code in
  Settings › Slack). A connection attempt nobody finished is deleted by
  the hourly sweep (the Worker's existing Cron Trigger, which runs it
  apart from the files sweep), and the token Slack gave it is revoked at
  Slack. A finish that is refused (that Slack workspace is connected
  elsewhere, this one to another Slack workspace) ends the attempt and
  revokes its token at once. Neither revokes a token while the same
  Slack account is connected in Zeke: Slack may have handed out the
  same grant, and revoking it would disconnect that account too.
- **Disconnecting.** Settings › Slack's ⋯ menu. It deletes the
  workspace's Slack tokens at once and revokes them at Slack in the
  background; it removes nothing else.
- **People leaving.** A member who leaves the workspace or is removed
  takes their Slack token with them: it is revoked at Slack in the
  background, unless the same Slack account is still connected in
  another Zeke workspace.
- **Revoking is best effort.** If Slack cannot be reached at that moment,
  the token is gone from Zeke but still works at Slack until the person
  removes Zeke Sync in Slack's settings (or an admin uninstalls it). The
  logs say "Revoking a Slack token failed at Slack: …".
- **Events.** Slack posts to `/api/slack/events`. The server checks
  Slack's signature and timestamp (five minutes either way) before reading
  anything, and answers at once. So far it acts only on `tokens_revoked`
  (that person's account shows as disconnected by Slack) and
  `app_uninstalled` (the workspace shows as disconnected by Slack); every
  other event is answered and dropped.

## Without Slack

A server without the four Slack secrets runs as before: its Slack page
says "Slack is not set up on this server", and `/api/slack/events`
answers 404. Some but not all of the secrets, or an encryption key that is
not 32 bytes, stop the server at start-up with a message naming the
problem.

## When something is wrong

- **Slack says the request URL did not answer.** The server is not
  running at the app's address, or its signing secret is not the app's
  (it answers 401 to a request it cannot verify). A clock more than five
  minutes off refuses every event too.
- **"Slack was not connected" on the callback page.** The person cancelled
  at Slack, Slack refused the code (an app whose redirect URL is not
  exactly `<address>/api/slack/oauth/callback`), or the install was for a
  whole Enterprise organisation, which Zeke does not take.
- **"This link has expired or was already used."** The attempt is older
  than ten minutes, or its page was opened twice. Start again in the app.
- **A workspace shows as disconnected by Slack.** Zeke Sync was
  uninstalled in Slack, which also happens by itself when the person who
  installed it leaves the Slack workspace or becomes a guest there. An
  owner or admin connects again.
- The logs say what failed in fixed sentences only ("Connecting Slack
  failed at Slack: rate limited."), never a token, a code, a name or an
  id.
