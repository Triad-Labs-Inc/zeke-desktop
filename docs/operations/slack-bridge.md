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
  apart from the files sweep). A person can start again freely, but no
  more than five approved attempts of theirs may wait to finish at once.
- **Disconnecting.** Settings › Slack's ⋯ menu. It deletes the
  workspace's Slack tokens at once, ends every attempt still waiting to
  finish, and removes nothing else.
- **People leaving.** A member who leaves the workspace or is removed
  takes their Slack token with them.
- **Revoking.** Every token that leaves Zeke (a disconnect, a member
  leaving, a refused or expired attempt, a token the callback did not
  keep, an account whose token no longer decrypts) moves to the
  `slack_tokens_to_revoke` table in the same transaction, still
  encrypted. Each one Zeke can read is revoked at Slack right after,
  apart from the others; one that no longer decrypts cannot be sent to
  Slack, so it only waits there (see "Zeke can no longer read this
  connection" below). Whatever Slack did not confirm stays there: the
  hourly sweep tries again (at most 50 a run), after Slack's
  `Retry-After` or a backoff that grows to six hours, and gives up after
  seven days ("Zeke gave up revoking … Slack tokens after 7 days of
  trying."). A token is never revoked while the same Slack account is
  connected in Zeke or held by an attempt waiting to finish, checked just
  before calling Slack: Slack hands back the same grant on every
  authorization, and revoking it would disconnect that account too
  ("… queued Slack tokens were kept at Slack: their accounts are connected
  again.").
- **A dead token.** When Slack answers a call made with a person's token
  that the token is dead, that account shows as needing to connect again,
  and when it was the workspace's last token, the workspace shows as
  disconnected by Slack. A token that no longer decrypts (the encryption
  key changed) is found the same way, and also each time the person opens
  Settings › Slack (the server decrypts their token to check, without
  calling Slack); that account shows "Zeke can no longer read this
  connection" and its token moves to the revocation queue. An owner or
  admin presses Connect again in Settings › Slack.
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
  than ten minutes, its page was opened twice, or the person pressed
  Connect again meanwhile (a new start replaces the older one). Start
  again in the app.
- **"Zeke can no longer read this connection. Connect again."** The
  server's `SLACK_TOKEN_ENCRYPTION_KEY` is not the one the tokens were
  stored under. Each account Zeke found that way keeps no token: its
  token went to the revocation queue, still encrypted under the old key,
  so its owner or admin must connect again whatever key the server has.
  - Putting the old key back helps little and costs a lot. It lets
    accounts not found yet (nobody opened their Settings › Slack or used
    them since the change) read as before, and lets the queued tokens be
    revoked by the next sweeps, if it is back within seven days of each
    token being queued (when Zeke found it unreadable, not when the key
    changed); after that Zeke gives up on them, and they stay valid at
    Slack until the person removes Zeke Sync there.
  - It never reconnects an account. And every account connected under
    the new key since the change stops decrypting in turn and must
    connect again.
  - A queued token whose person has meanwhile connected again as the same
    Slack user is dropped without being revoked: Slack may have handed
    back the same grant, now in use.
  - So change the key only on purpose, while nobody is connecting, and
    expect every connection to need connecting again. While two versions
    of the Worker serve during a deploy, one can find the other's new
    tokens unreadable and mark them so.
- **A workspace shows as disconnected by Slack.** Zeke Sync was
  uninstalled in Slack, which also happens by itself when the person who
  installed it leaves the Slack workspace or becomes a guest there. An
  owner or admin connects again.
- **Known windows.**
  - A disconnect that lands while another admin's callback is between
    exchanging the code with Slack and holding the result lets that
    attempt hold a token the disconnect never saw, and finish with it.
    The connection then works until the first call with that token, which
    Slack answers as dead after the disconnect's revocation (or works, if
    the revocation was skipped because that Slack account was live), and
    the account then asks to connect again.
  - On a server with live delivery off (no rooms), nothing runs after a
    request, so the revocation right after a queueing never happens: only
    the hourly sweep revokes queued tokens, at most 50 an hour.
- The logs say what failed in fixed sentences only ("Connecting Slack
  failed at Slack: rate limited."), never a token, a code, a name or an
  id.
