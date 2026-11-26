# Zeke Desktop

A desktop workspace where people and agents work together. Private while it is being built.

Read [AGENTS.md](AGENTS.md) before changing anything.

## Develop

With Node 24.11 or newer, pnpm and Docker:

```sh
pnpm install
pnpm db:up        # Postgres 18 in Docker, on 127.0.0.1:54320
pnpm db:migrate   # create the tables
pnpm check        # format, lint, type-check, tests and build
pnpm alchemy dev  # the Worker, at http://localhost:1337
```

`pnpm alchemy dev` needs an Alchemy profile signed in to Cloudflare and
Infisical. `curl http://localhost:1337/health` then answers with
`"database":"ok"`.
