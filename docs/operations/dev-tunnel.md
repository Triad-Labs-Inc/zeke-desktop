# A dev tunnel of your own

Slack has to reach the server, and a second computer may need to as well,
so the local server needs a public `https` address that stays the same
from day to day. A named Cloudflare tunnel gives it one. Each developer
makes their own tunnel, on their own Cloudflare account and domain, and
keeps its address to themselves: nothing about it goes into the
repository.

`pnpm dev:tunnel` then runs the server at that address, and
`pnpm dev:tunnel:app` runs the desktop app against it. Plain
`pnpm alchemy dev` and `pnpm --filter @zeke/desktop dev` on `localhost`
stay as they are, and need none of this.

For a one-off test on two computers without a domain of your own, a quick
tunnel is enough: see [two-computer-test.md](two-computer-test.md).

## Make the tunnel (once)

You need `cloudflared` (on a Mac, `brew install cloudflared`) and a domain
on your Cloudflare account. Below, `<your tunnel address>` is the host name
you pick for it, such as a subdomain of that domain.

1. Sign `cloudflared` in to your Cloudflare account. It opens the browser
   and saves a certificate under `~/.cloudflared`:

   ```sh
   cloudflared tunnel login
   ```

2. Create the tunnel. It prints the tunnel's id and saves its credentials
   in `~/.cloudflared/<tunnel id>.json`:

   ```sh
   cloudflared tunnel create zeke-desktop-dev
   ```

3. Point your address at it. This adds a DNS record on your domain:

   ```sh
   cloudflared tunnel route dns zeke-desktop-dev <your tunnel address>
   ```

4. Write `~/.cloudflared/zeke-desktop-dev.yml`. The first `ingress` entry
   with a `hostname` is the address `pnpm dev:tunnel` uses, and it must
   forward to the local Worker; the last entry answers everything else
   with 404:

   ```yaml
   tunnel: <tunnel id>
   credentials-file: /Users/<you>/.cloudflared/<tunnel id>.json

   ingress:
     - hostname: <your tunnel address>
       service: http://localhost:1337
     - service: http_status:404
   ```

   To keep the file elsewhere, start the commands with
   `ZEKE_TUNNEL_CONFIG=<path>`.

5. Let Google sign people in there. In the Google Cloud console, open the
   OAuth client whose ID is the `GOOGLE_CLIENT_ID` secret in Infisical
   (`dev`), and add this authorised redirect URI, keeping the `localhost`
   one:

   ```text
   https://<your tunnel address>/api/auth/callback/google
   ```

   Google can take a few minutes to apply it.

6. For Slack, make your own test Slack app as
   [slack-app.md](slack-app.md) shows, with `https://<your tunnel address>`
   as its address.

## Run it

```sh
pnpm db:up
pnpm db:migrate
pnpm dev:tunnel
```

`pnpm dev:tunnel` starts `pnpm alchemy dev` with `ZEKE_PUBLIC_URL` set to
your tunnel's address, and the tunnel beside it, with each one's output
prefixed (`[server]`, `[tunnel]`). Ctrl-C stops both, and so does
closing the terminal. Either one stopping by itself stops the other and
makes the command fail, whatever that one's exit code. Each runs in a process group of its own, which the
command signals as a whole, so `workerd` never keeps port 1337 after a
stop.

The command never prints the address: it says "the address in
`~/.cloudflared/zeke-desktop-dev.yml`", and where the server or
`cloudflared` print something private it shows a placeholder instead:
`<tunnel address>` for every ingress host name in the file, `<tunnel id>`
for the tunnel's id, `<credentials file>` for the credentials file's
path, and `~` for your home folder. Without the file, or without
`cloudflared`, it says what is missing and stops.

`alchemy dev` writes the address nowhere in the repository's folders: on
2026-12-01 no file under `.alchemy/` (its local state, logs and bundles,
which git ignores) or anywhere else in a worktree held it after a run with
`ZEKE_PUBLIC_URL` set. Check again with
`grep -rlF "$(awk '/hostname:/{print $NF; exit}' ~/.cloudflared/zeke-desktop-dev.yml)" .alchemy | wc -l`,
which prints a count only.

While it runs, the server signs people in only on the tunnel's address
(Better Auth trusts only its public address), so the desktop app must use
it too. In another terminal:

```sh
pnpm dev:tunnel:app
```

That starts the development app with `ZEKE_SERVER_URL` set to the same
address. On a second computer, run the same command with your config file
copied there, or start the app with
`ZEKE_SERVER_URL=https://<your tunnel address>`.

The app keeps accounts, the chosen workspace and its cache separately for
each server address, because a session belongs to the server that issued
it. So the first start against the tunnel shows no accounts: sign in once.
Going back to `pnpm --filter @zeke/desktop dev` brings back the accounts
signed in to `localhost`, untouched.

## A second developer

Each developer makes their own tunnel, their own config file and their own
test Slack app, as above: two people never share a tunnel, since only one
server can answer at an address, and a Slack app sends its events to one
address. Your address goes into your own Google redirect URI and your own
Slack app, never into the repository.
