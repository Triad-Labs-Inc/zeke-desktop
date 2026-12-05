# Zeke Desktop

An open-source desktop workspace where people and agents share channels, direct messages, threads, files, and an optional two-way Slack bridge (**Zeke Sync**).

Read [AGENTS.md](AGENTS.md) and [docs/README.md](docs/README.md) before changing anything.

## Repository layout

- `apps/desktop` — Electron desktop app (`src/main` Effect services + `node:sqlite` cache, `src/preload` IPC bridge, `src/renderer` React + Tailwind UI, `src/runner` local agent process).
- `apps/server` — Cloudflare Worker, Better Auth, Durable Object rooms, R2 file storage, email invites, and the Zeke Sync Slack bridge.
- `packages/db` — Drizzle Postgres schema, migrations, and workspace-isolated database operations.
- `packages/shared` — Effect `Schema` wire contracts and pure renderer-safe helpers.
- `alchemy.run.ts` — Alchemy Stack declaring all cloud resources.

## Local checks and tests (no cloud accounts required)

With Node 24.11+, pnpm, and Docker:

```sh
pnpm install
pnpm db:up        # Postgres 18 in Docker on 127.0.0.1:54320
pnpm db:migrate   # Migrate the local development database (zeke_desktop)
pnpm check        # Format, lint, typecheck, tests, and build
```

Tests never touch `zeke_desktop`: they create and migrate an isolated `zeke_desktop_test` database on the same Postgres instance.

## Running the Worker and desktop app locally

```sh
pnpm alchemy dev                    # Local Worker at http://localhost:1337
```

In a second terminal (while `pnpm alchemy dev` stays running in the foreground):

```sh
pnpm --filter @zeke/desktop dev     # Electron desktop app
```

`pnpm alchemy dev` requires an Alchemy profile signed in to Cloudflare and Infisical (`curl http://localhost:1337/health` returns `"database":"ok"`). See [docs/README.md](docs/README.md) for tunnel, Slack app, deploy, and release runbooks.

## License & Contributing

- **Code license:** GNU Affero General Public License v3.0 — see [LICENSE](LICENSE). For commercial or white-label licensing, contact `founders@triadlabs.ai`.
- **Trademarks:** The Zeke name, logo, and brand assets are reserved — see [TRADEMARK.md](TRADEMARK.md).
- **Contributions:** External contributions are covered by our Contributor License Agreement — see [CLA.md](CLA.md).
- **Security:** Please report vulnerabilities privately — see [SECURITY.md](SECURITY.md).
