# Zeke Desktop

Zeke Desktop is an open-source (MIT) desktop and mobile workspace where humans and agents share channels, direct messages, threads, files, collaborative Docs/Slides/Sheets in Spaces, a local Agentic Studio, and an optional two-way Slack bridge (**Zeke Sync**). Electron (`apps/desktop`) and Expo React Native (`apps/mobile`) clients talk to a Cloudflare Worker + Durable Objects + Queues + Postgres + R2 backend declared as one Alchemy Stack.

## What makes Zeke Desktop special?

### 1. Open at the core, self-hostable in one Stack

All cloud infrastructure is declared in [alchemy.run.ts](alchemy.run.ts) so anyone can deploy the same stack we run (`work.zeke.so`) to their own Cloudflare + PlanetScale accounts. Source code is licensed under the MIT License ([LICENSE](LICENSE)); names, logos, and domains are reserved ([TRADEMARK.md](TRADEMARK.md)).

### 2. Workspace isolation and privacy first

Every row belongs to a workspace, and `packages/db` enforces isolation at the type level (`WorkspaceMember`, `ChannelAccess`, `DocAccess`, `SpaceAccess`, `LinkedChannel`). Rooms never store message text. Personal logins stay on the user's machine; local Studio data stays in an isolated per-`(accountId, workspaceId)` SQLite database; Slack user tokens are encrypted at rest; no admin can enable Slack DM sync for someone else or read their DMs.

### 3. Fast, quiet desktop software

Messages cache locally in `node:sqlite`, offline sends queue automatically, and UI copy stays plain and calm. Slowness in commands, tests, queries, or rendering is treated as a bug.

## Terminology

- **you** = the agent reading this file. **we / maintainers** = the people building Zeke Desktop.
- **member / guest / channel / conversation / room / doc / Space / Studio / harness / Zeke Sync / Keep messages**: see [00_glossary.md](docs/internals/00_glossary.md).

## Ways to hurt yourself

1. **Touching the dev database from tests.** Tests use `zeke_desktop_test` (never `zeke_desktop`; `refuseDevelopmentDatabase` enforces it). Never run tests or destructive scripts against `zeke_desktop`.
2. **Hand-editing Drizzle migrations.** After editing `packages/db/src/schema.ts`, run `pnpm db:generate` and commit what it writes. Never hand-edit generated SQL or snapshots, and never use `drizzle-kit push`. Backfills go in custom migrations (`drizzle-kit generate --custom`).
3. **Leaking secrets, emails, or dev tunnel URLs.** This repository is **public**. Never commit secrets, personal emails (the one allowed public contact address is `founders@triadlabs.ai`), or a personal dev tunnel hostname anywhere in code, commits, PRs, issues, tests, or logs.
4. **Writing Effect 3 from memory.** This codebase uses **Effect 4**. Check `node_modules/effect` before writing non-trivial Effect code; `effect-tsgo` rejects floating Effects.

## Non-negotiable design decisions

1. **Workspace isolation is ours.** Every workspace operation takes a `WorkspaceMember` (from `findWorkspaceMember`), every channel operation takes a `ChannelAccess` (from `findChannelAccess`), every doc operation takes a `DocAccess` (from `findDocAccess`), every Space operation takes a `SpaceAccess` (from `findSpaceAccess`), and every Slack-channel write takes a `LinkedChannel` (from `findLinkedChannel`). Never trust a workspace, channel, doc, Space, or user ID from a payload or model output. A connected agent's tools are defined only through `connectedAgents/agentTool.ts`, which also narrows a person's channels and DMs to what that agent may reach. See [02_auth-and-isolation.md](docs/internals/02_auth-and-isolation.md).
2. **Postgres is the single source of truth.** Workspace `Room`s keep only short-lived state (presence, typing, routing notes) and rebuild on wake. Three owner-approved exceptions: (a) a doc room (`DocRoom`) holds a collaborative doc's, deck's, or workbook's authoritative editing copy (Yjs updates) in its Durable Object SQLite storage and projects a readable copy to Postgres while access stays in Postgres; (b) **Agentic Studio** in `apps/desktop` keeps private chats, runs, projects, worktrees, checkpoints, and the private file library in an authoritative per-`(accountId, workspaceId)` local SQLite database strictly separate from the disposable server cache; (c) the **apps a person connects** to Studio are kept with their sign-ins on their computer only, in one encrypted file per Zeke account, each used only in the workspaces it is granted to.
3. **A channel can move to its own room later.** Message sequence numbers are per channel and issued by Postgres in the insert transaction.
4. **Logins stay where they belong.** Desktop session tokens live in Electron's main process (`safeStorage`), never the renderer; mobile session tokens live in OS secure storage (`expo-secure-store`: iOS Keychain / Android Keystore). Users sign in to their local agent CLIs (Claude Code, Codex, Antigravity, OpenCode, Pi) and `gh` through those tools' own sign-in, which Studio may start after a click; Zeke never stores provider or GitHub credentials. Sign-ins to connected apps are the one exception to storing none of other services: main keeps them encrypted per Zeke account (`main/connections`), never for an agent CLI or GitHub, and never shows them to the window, the runner, or an agent. Slack tokens are encrypted in Postgres.
5. **Effect on server, main process, and runner; plain React in windows and mobile.** Product rules depend on Effect services with tagged errors; Cloudflare and Electron implementations are Layers. Wrap each Promise SDK in one module. `apps/desktop/src/studio` stays plain Node (no Effect, no Electron) so main and runner share it; `apps/mobile`, `@zeke/doc-format`, `@zeke/doc-editor`, `@zeke/board-editor`, and `@zeke/doc-sync` stay Effect-free (and ES2022 for Hermes where mobile bundles them).
6. **One Schema per event.** Server and desktop import the same Effect `Schema` from `@zeke/shared` for every wire contract.
7. **Official SDKs where one works on Workers.** Slack is the exception: call Slack's Web API with plain `fetch` in `apps/server/src/slack/slackApi.ts` with `@slack/types` and Web Crypto signature verification (`@slack/web-api` fails on Workers).
8. **Infrastructure is the Alchemy Stack.** Declare every cloud resource in `alchemy.run.ts`; no `wrangler.toml` or hand-created resources.
9. **Secrets live in Infisical.** `prod` stage reads Infisical `prod`; everything else reads `dev`. Never store real secrets in `.env` files.
10. **Pin beta/RC and internals-coupled deps to exact versions.** Keep `alchemy`, `@alchemy.run/*`, `drizzle-orm`, `drizzle-kit`, `@ui-sdk/*`, `better-auth`, `@better-auth/*`, `@modelcontextprotocol/*`, `pdfjs-dist`, `yjs`, `y-protocols`, `lib0`, `@tiptap/*`, `@ironcalc/wasm-xlsx`, `pptxgenjs`, `perfect-freehand`, `@fontsource-variable/shantell-sans`, `@anthropic-ai/claude-agent-sdk`, `react-native-webview`, `expo-share-intent`, `@json-render/*`, and `zod` pinned and upgrade deliberately.

## Do not add

Ask before breaking one of these:

- `zod` or `hono` (use Effect `Schema` and Effect HTTP). Two approved exceptions, both enforced by `.oxlintrc.json`: json-render needs `zod`, so both may be imported by `apps/desktop/src/renderer/lib/generatedUi/jsonRender.ts` and `zodWithoutEval.ts`; and Better Auth's OAuth plugins and the MCP SDK need `zod`, so `apps/server/src/connectedAgents/**` may import it. Nowhere else: the MCP client in `apps/desktop/src/main/connections/remote`, the only place in the desktop app that may import `@modelcontextprotocol/*`, does without it. Never add `@json-render/shadcn` (it brings Radix).
- `@slack/web-api`, `@slack/bolt`, or Vercel AI SDK (`useChat`).
- Clerk or Better Auth organization/multi-session plugins.
- `@zeke/db` in `apps/desktop` or `apps/mobile`, or any Postgres query outside `packages/db`.
- `wrangler` configs, Redis, a second database, or a dedicated search service (search is Postgres full-text).
- Radix, Base UI, React Aria, shadcn CLI primitives, or `@ui-sdk/*` / `frimousse` imports outside `apps/desktop/src/renderer/components/ui`, or any third-party UI component library in `packages/doc-editor` or `packages/board-editor`.
- `lucide-react-native` barrel imports in `apps/mobile` (import icons from `src/ui/icons.ts` because Metro does not tree-shake).
- `pdfjs-dist` imports outside `lib/pdf.ts` and `lib/pdfWorker.ts`.
- Email as a sign-in method (sign-in is Google only; email delivers invite links only) or any store for local agent CLI (Claude Code, Codex, Antigravity, OpenCode, Pi) or GitHub (`gh`) credentials.

## Commands and verifying

Run from repo root with Node 24.11+, pnpm, and Docker:

```sh
pnpm install
pnpm db:up          # Local Postgres 18 on 127.0.0.1:54320
pnpm db:migrate     # Migrate dev DB (zeke_desktop)
pnpm db:generate    # Generate Drizzle migration after editing schema.ts
pnpm check          # format:check, lint, typecheck, test, build (CI parity)
pnpm alchemy dev    # Local Worker on http://localhost:1337
pnpm --filter @zeke/desktop dev             # Electron dev app
pnpm --filter @zeke/desktop electron-check  # Real Electron SQLite + WebSocket check
```

Iterate with targeted `pnpm --filter <pkg> exec vitest run <file>` and `pnpm typecheck` (`effect-tsgo`) rather than waiting on full-repo runs; run `pnpm check` before opening a PR. See [08_testing.md](docs/internals/08_testing.md) for test-suite constraints and `docs/operations/` for tunnel, deploy, and release commands.

## Pull requests and workflow

- Work on a feature branch named `feat/<short-name>` and open a PR targeting `main` (or stack branches with `gh stack`). Never push directly to `main`, and never merge, deploy, or tag a release without explicit user authorization.
- Before pushing code changes, run `pnpm check` and the required correctness/security and code-quality reviews; resolve confirmed findings and re-check. Markdown-only changes and dependency/lockfile bumps skip code review (add `--label skip-review` or `[skip-review]` to skip Greptile too). Desktop release-bump PRs (`apps/desktop/package.json` version bump + `release-notes/<version>.md`, titled `release(desktop): ...` with `--label release`) skip both code and Greptile reviews (configured in `.greptile/config.json`).
- Keep PRs small, typed, and compiling. Explain user-visible results clearly; never commit screenshots, binaries, plans, handoffs, or scratch files.

## Documentation

Most code changes do not need a documentation change. Agents can read the code.

- `docs/internals/` holds architectural decisions and their reasons, cross-component constraints, and traps that are hard to see in the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the code answers it, leave it out.
- Do not enumerate fields, routes, or UI states, narrate control flow, maintain file catalogs, or append PR summaries or "Not yet tested" checklists. Link to source instead of copying it.
- When a documented decision changes, rewrite or remove the affected text. Put local reasons in a short code comment near the code.
- `docs/operations/` holds maintainer setup, deploy, self-hosting, and debugging runbooks.

## Where code lives

- `apps/desktop`: Electron app (`src/main` Effect services + disposable `node:sqlite` cache + authoritative Studio SQLite store + IronCalc WASM worker, `src/preload` IPC bridge, `src/renderer` plain React + Tailwind + UI SDK including Docs/Slides/Sheets/Studio, `src/runner` multi-harness agent utility process, `src/studio` shared plain-Node helpers).
- `apps/desktop/src/renderer/lib/generatedUi`: draws the questions agents lay out as JSON (json-render plus our own components). The app may import only its `generated-question.tsx` (`.oxlintrc.json` enforces it), which loads the rest with the first question; the rules, limits, and agents' guide are in `@zeke/shared/generatedUi*`, without json-render or zod, so main can use them too.
- `apps/mobile`: Expo iOS & Android app (`app/` Expo Router screens, `src/lib` plain-TypeScript client + `expo-sqlite` cache + mobile formula engine, `src/state` session controllers, `editor-web/` offline-bundled WebView pages for prose docs and whiteboards). It imports only Effect-free `@zeke/shared/<module>` subpaths (`.oxlintrc.json` enforces it) and keeps session tokens in OS secure storage (`expo-secure-store`) only.
- `apps/server`: Cloudflare Worker (`Server.ts`), Better Auth, Durable Object workspace `Room`s and per-document `DocRoom`s, R2 message files/doc images/custom emoji & releases, Cloudflare Queues (Slack live/history, mobile pushes, doc projections), PostHog email invites, APNs/FCM pushes, Universal Links & Android App Links, and the Zeke Sync Slack bridge.
- `packages/db`: Drizzle schema, migrations, and all Postgres operations (tables stay private; subpath `@zeke/db/testing` is test-only).
- `packages/shared`: Effect `Schema` wire contracts and pure Effect-free helpers (`lowercase` filenames) safe for the renderer and mobile bundles.
- `packages/doc-format`: Effect-free, ES2022 shared Yjs + Tiptap document format for prose docs, decks (Slides), and workbooks (Sheets).
- `packages/doc-editor`: Effect-free shared Tiptap prose editor UI (plain React, zero third-party UI libraries) mounted in both desktop and the mobile WebView.
- `packages/board-editor`: Effect-free whiteboard canvas and tools (plain React and a 2D canvas, zero third-party UI libraries); mounted in both desktop and a mobile WebView; its host brings syncing, presence, the header, and uploads. Its `cardContents` decides what a board's cards ask for, show and let go of on desktop and phone, and runs on Hermes too (ES2022, no DOM).
- `packages/doc-sync`: Effect-free, ES2022 Yjs binary sync state machine shared by desktop main and mobile.
- `alchemy.run.ts`: The Alchemy Stack declaring every Cloudflare and PlanetScale resource.

### Internal docs by area

Read the matching doc before changing code in that area:

| Area                                            | Read first                                                                                      |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Glossary & domain terms                         | [00_glossary.md](docs/internals/00_glossary.md)                                                 |
| Architecture, Docs/Spaces, Stack & dep rules    | [01_architecture.md](docs/internals/01_architecture.md)                                         |
| Auth, isolation, Docs/Spaces access & invites   | [02_auth-and-isolation.md](docs/internals/02_auth-and-isolation.md), [SECURITY.md](SECURITY.md) |
| Channels, DMs, messages, retention & live       | [03_messaging-and-live.md](docs/internals/03_messaging-and-live.md)                             |
| Files, storage pool, doc media & custom emoji   | [04_files-and-media.md](docs/internals/04_files-and-media.md)                                   |
| Desktop shell, cache, Studio, runner & releases | [05_desktop-and-cache.md](docs/internals/05_desktop-and-cache.md)                               |
| Window & mobile UI, tokens, UI SDK & composer   | [06_ui-and-tokens.md](docs/internals/06_ui-and-tokens.md)                                       |
| Slack bridge (Zeke Sync, bot & DM sync)         | [07_slack-bridge.md](docs/internals/07_slack-bridge.md)                                         |
| Testing, plan tests & performance               | [08_testing.md](docs/internals/08_testing.md)                                                   |
| Setup, tunnel, deploy & release runbooks        | [docs/README.md](docs/README.md)                                                                |

## Taste

- Boring, explicit, well-named code over clever abstractions. Add structure only when a real need forces it.
- Complexity stays at the adapter boundary (Cloudflare, Electron, Slack, Better Auth, PostHog); product rules stay pure.
- Server and main-process features are Effect services with typed tagged errors; the renderer stays plain React without bundling Effect.
- Keep comments for invariants, external quirks, or constraints the code cannot show — never narrate what the next line does.
- Slowness is a bug: fix slow tests, queries, or commands before working around them.
- If a rule here conflicts with the task in front of you, say so clearly and get approval before breaking it.
