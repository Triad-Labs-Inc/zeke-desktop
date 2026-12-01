# Testing with two computers

How to run the server on one computer and reach it from a second one, for
example to send an invite from one account and accept it with another. The
first computer runs the local Postgres and `alchemy dev`; a Cloudflare quick
tunnel gives it a public `https` address that the second computer can reach.

A quick tunnel needs no Cloudflare account and creates no resource. Its
address is random and changes every time the tunnel starts. For an address
that stays the same, which Slack needs, make a named tunnel of your own and
use `pnpm dev:tunnel`: see [dev-tunnel.md](dev-tunnel.md).

## On the computer that runs the server

1. Start the database and apply the migrations:

   ```sh
   pnpm db:up
   pnpm db:migrate
   ```

2. Start the tunnel in its own terminal. It forwards to the port `alchemy dev`
   uses:

   ```sh
   cloudflared tunnel --url http://localhost:1337
   ```

   It prints an address like `https://<random words>.trycloudflare.com`. That
   address is the tunnel host used below. (`cloudflared` comes from
   Cloudflare; on a Mac, `brew install cloudflared`.)

3. In the Google Cloud console, open the OAuth client whose ID is the
   `GOOGLE_CLIENT_ID` secret in Infisical, and add this to its authorised
   redirect URIs:

   ```text
   https://<tunnel host>/api/auth/callback/google
   ```

   Keep `http://localhost:1337/api/auth/callback/google` there too. Because a
   quick tunnel's address changes on every start, repeat this step each time,
   and remove old tunnel addresses when you are done. Google can take a few
   minutes to apply a change.

4. Start the server with the tunnel's address as its public address:

   ```sh
   ZEKE_PUBLIC_URL=https://<tunnel host> pnpm alchemy dev
   ```

   `ZEKE_PUBLIC_URL` must be an origin only: `https://` and the host, with no
   path and no trailing slash. Anything else stops the start with a message
   that says so. Without it, the server uses `http://localhost:1337`.

   The server now signs people in and builds invite links on the tunnel's
   address. Better Auth trusts only that address, so on this computer too,
   open `https://<tunnel host>/sign-in`, not `localhost`. The desktop app on
   this computer must use the tunnel's address as well (see below).

5. Check that it answers: `https://<tunnel host>/health` shows a report with
   `"database": "ok"`.

When you stop, stop `alchemy dev` and the tunnel, and start `alchemy dev`
again without `ZEKE_PUBLIC_URL` to go back to `localhost`.

## The desktop app on either computer

A development run of the desktop app talks to `http://localhost:1337` unless
it is started with `ZEKE_SERVER_URL`. While the tunnel is in use, start it
with the tunnel's address on both computers, the one that runs the server
included, because the server signs people in only on that address:

```sh
ZEKE_SERVER_URL=https://<tunnel host> pnpm --filter @zeke/desktop dev
```

`ZEKE_SERVER_URL` follows the same rule as `ZEKE_PUBLIC_URL`: an origin
only, with no path and no trailing slash. A value that breaks the rule is
not replaced by `localhost`: the app then talks to no server, and its
sign-in screen says why. An installed build ignores the setting.

Each server keeps its own sign-ins. The app saves accounts and the chosen
workspace separately for every server address, because a session belongs
to the server that issued it. So you sign in once per server: the first
start with a tunnel's address shows no accounts, and starting again
without `ZEKE_SERVER_URL` brings back the accounts signed in to
`localhost`, untouched. A quick tunnel's address changes on every start,
so each new tunnel needs a new sign-in.

## On the second computer

1. Clone the repository and install, with Node 24.11 or newer and the pnpm
   version in `package.json`:

   ```sh
   git clone <repository address>
   cd zeke-desktop
   pnpm install
   ```

   This computer needs no database, no Cloudflare or Infisical sign-in and
   no tunnel.

2. Start the desktop app with the tunnel's address, as above:

   ```sh
   ZEKE_SERVER_URL=https://<tunnel host> pnpm --filter @zeke/desktop dev
   ```

3. Sign in. The browser opens `https://<tunnel host>/sign-in`; sign in with
   Google there. The page then opens the app, or shows a code to paste into
   it.

4. On the first computer, create an invite link on the workspace's Members
   page and send it to this computer (a chat message is fine; the link is
   the invite, so treat it like a password until it is used or expires).

5. Accept the invite, one of two ways:

   - Open the link in the browser. The invite page says which workspace it
     is for and offers to open the app. A link copied from a development
     app already carries `?desktop_build=development`, so the page opens
     the development app.
   - Or copy the whole link, or just the code after `#`, into the app's
     "Join with a code".

   The app shows the workspace and the role, and asks which signed-in
   account joins. If no account is signed in yet, sign in first; the invite
   waits. After joining, the workspace appears in the rail, selected.

How the link reaches the app differs per system. macOS hands it to the
running app. Windows starts a second copy with the link, which passes it on.
A development run on Linux has no desktop entry for the `zeke-desktop-dev`
scheme, so the browser may not open the app at all: paste the link into
"Join with a code" (and the sign-in code into the sign-in screen) instead.

## If something does not work

- Sign-in fails with an error from Google about the redirect URI: the
  address in step 3 does not match the tunnel's current address exactly.
- Sign-in fails on the server with an invalid origin: the page was opened on
  an address other than `ZEKE_PUBLIC_URL`.
- An invite link starts with `http://localhost:1337`: the server was started
  without `ZEKE_PUBLIC_URL`. A link keeps the address it was made with; paste
  it into the app's "Join with a code" (the app reads only the code after
  `#`, and asks its own server about it), or make a new link after
  restarting.
- The app says it is not talking to any server: `ZEKE_SERVER_URL` is not an
  origin. Quit, fix it, and start the app again.
- The app opens a sign-in page on `localhost` while the tunnel is in use:
  it was started without `ZEKE_SERVER_URL`.
