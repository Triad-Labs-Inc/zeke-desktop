# Zeke Desktop

A desktop workspace where people and agents work together.

Read [AGENTS.md](AGENTS.md) before changing anything.

## Develop

With Node 24.11 or newer, pnpm and Docker:

```sh
pnpm install
pnpm db:up        # Postgres 18 in Docker, on 127.0.0.1:54320
pnpm db:migrate   # create the tables of the development database
pnpm check        # format, lint, type-check, tests and build
pnpm alchemy dev  # the Worker, at http://localhost:1337
```

The tests never use the development database, `zeke_desktop`: they create
and migrate their own, `zeke_desktop_test`, on the same Postgres.

`pnpm alchemy dev` needs an Alchemy profile signed in to Cloudflare and
Infisical. `curl http://localhost:1337/health` then answers with
`"database":"ok"`.

## License & Contributing

- **Code license:** GNU Affero General Public License v3.0 — see [LICENSE](LICENSE). For commercial or white-label licensing, contact `founders@triadlabs.ai`.
- **Trademarks:** The Zeke name, logo, and brand assets are reserved — see [TRADEMARK.md](TRADEMARK.md).
- **Contributions:** External contributions are covered by our Contributor License Agreement — see [CLA.md](CLA.md).
- **Security:** Please report vulnerabilities privately — see [SECURITY.md](SECURITY.md).
