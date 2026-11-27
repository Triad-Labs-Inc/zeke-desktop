# Testing with two computers

How to run the server on one computer and reach it from a second one, for
example to send an invite from one account and accept it with another. The
first computer runs the local Postgres and `alchemy dev`; a Cloudflare quick
tunnel gives it a public `https` address that the second computer can reach.

A quick tunnel needs no Cloudflare account and creates no resource. Its
address is random and changes every time the tunnel starts.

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

## On the second computer

TODO (desktop app): how to point a development build of the desktop app at
the tunnel with `ZEKE_SERVER_URL`, sign in, and accept an invite link.

## If something does not work

- Sign-in fails with an error from Google about the redirect URI: the
  address in step 3 does not match the tunnel's current address exactly.
- Sign-in fails on the server with an invalid origin: the page was opened on
  an address other than `ZEKE_PUBLIC_URL`.
- An invite link starts with `http://localhost:1337`: the server was started
  without `ZEKE_PUBLIC_URL`. A link keeps the address it was made with; paste
  its code (everything after `#`) into the app, or make a new link after
  restarting.
