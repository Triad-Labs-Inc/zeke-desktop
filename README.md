# Zeke Desktop

An open-source workspace for desktop (macOS / Electron) and mobile (iOS & Android / Expo) where people and agents share channels, direct messages, threads, files, collaborative **Docs, Slides, Sheets, and Whiteboards** in **Spaces**, a local **Agentic Studio**, and an optional two-way Slack bridge (**Zeke Sync**).

Read [AGENTS.md](AGENTS.md) and [docs/README.md](docs/README.md) before changing anything.

## What's in it

- **Messaging** — channels, direct messages, threads, a personal notes space, files, custom emoji, channel pins, saved messages with reminders, full-text search, email invites, and per-channel message retention.
- **Docs** — live collaborative prose docs with presence, inline comments, version history, per-person and channel sharing, and public read-only links.
- **Spaces** — shared collections with per-member roles (`view`, `comment`, `edit`) holding collaborative Docs, Slides decks, Sheets workbooks, and Whiteboards, with anchored comments, version history, and embedded whiteboard cards.
- **Studio** — a local desktop workspace for working with local coding agents (Claude Code, Codex, Antigravity, OpenCode, and Pi) across attached folders and isolated Git worktrees (with diffs, local commits, and `gh` PR review), alongside private Slides decks, Sheets workbooks, and Whiteboards — with editable Excel and CSV imports, PowerPoint and PDF previews, export to PowerPoint, Excel, CSV, PDF, and PNG, and publishing to Spaces.
- **Zeke Sync** — the Slack app that bridges chosen Slack channels and opted-in personal DMs with a workspace.

## Repository layout

- `apps/desktop` — Electron desktop app (`src/main` Effect services, disposable `node:sqlite` cache, authoritative local Studio SQLite store, and IronCalc WASM worker; `src/preload` IPC bridge; `src/renderer` React + Tailwind UI including Docs, Slides, Sheets, Whiteboards, and Studio; `src/runner` multi-harness agent utility process; `src/studio` shared plain-Node helpers).
- `apps/mobile` — Expo React Native app for iOS and Android (`app/` Expo Router screens, `src/lib` plain-TypeScript client + `expo-sqlite` cache + formula engine, `src/state` session controllers, `editor-web/` offline-bundled prose doc and whiteboard WebViews, APNs & FCM push notifications, share extensions, and Universal Links / Android App Links).
- `apps/server` — Cloudflare Worker, Better Auth, Durable Object workspace `Room`s and per-document `DocRoom`s, R2 file & release storage, Cloudflare Queues (Slack live/history, mobile push, doc projections), PostHog email invites, APNs & FCM pushes, and the Zeke Sync Slack bridge.
- `packages/db` — Drizzle Postgres schema, migrations, and workspace-isolated database operations.
- `packages/shared` — Effect `Schema` wire contracts and pure Effect-free helpers (`lowercase` filenames) safe for the desktop renderer and mobile bundles.
- `packages/doc-format` — Effect-free, ES2022 shared Yjs + Tiptap document format for prose docs, decks (Slides), workbooks (Sheets), and whiteboards.
- `packages/doc-editor` — Effect-free shared Tiptap prose editor UI mounted in the desktop window and the mobile WebView.
- `packages/board-editor` — Effect-free whiteboard canvas and tools mounted in the desktop window and the mobile WebView.
- `packages/doc-sync` — Effect-free, ES2022 Yjs binary sync state machine shared by desktop and mobile.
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

## Running the Worker, desktop app, and mobile app locally

```sh
pnpm alchemy dev                    # Local Worker at http://localhost:1337
```

In a second terminal (while `pnpm alchemy dev` stays running in the foreground):

```sh
pnpm --filter @zeke/desktop dev     # Electron desktop app
```

To run the Expo mobile app locally:

```sh
pnpm --filter @zeke/mobile start    # Expo dev server (or `ios` / `android` for native builds)
```

`pnpm alchemy dev` requires an Alchemy profile signed in to Cloudflare and Infisical (`curl http://localhost:1337/health` returns `"database":"ok"`). See [docs/README.md](docs/README.md) for tunnel, Slack app, deploy, and release runbooks.

## License & Contributing

- **Code license:** MIT License — see [LICENSE](LICENSE). For trademark permission or other licensing questions, contact `founders@triadlabs.ai`.
- **Trademarks:** The Zeke name, logo, and brand assets are reserved — see [TRADEMARK.md](TRADEMARK.md).
- **Contributions:** External contributions are covered by our Contributor License Agreement — see [CLA.md](CLA.md).
- **Security:** Please report vulnerabilities privately — see [SECURITY.md](SECURITY.md).
