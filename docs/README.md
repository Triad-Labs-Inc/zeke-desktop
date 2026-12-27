# Zeke Desktop Docs

Internal docs capture architectural decisions, trust boundaries, cross-component invariants, and
implementation traps that the source alone does not explain. Most code changes do not need an
internal doc update; follow [AGENTS.md](../AGENTS.md#documentation) before adding anything.

## Internals (in reading order)

- [00 · Glossary](./internals/00_glossary.md)
- [01 · Architecture, Docs/Spaces, and Stack](./internals/01_architecture.md)
- [02 · Auth, isolation, Docs/Spaces access, roles, and invites](./internals/02_auth-and-isolation.md)
- [03 · Messaging, retention, and live delivery](./internals/03_messaging-and-live.md)
- [04 · Files, storage pool, doc media, and custom emoji](./internals/04_files-and-media.md)
- [05 · Desktop shell, SQLite cache, Studio, runner, and releases](./internals/05_desktop-and-cache.md)
- [06 · Window & mobile UI, tokens, and composer](./internals/06_ui-and-tokens.md)
- [07 · Slack bridge (Zeke Sync)](./internals/07_slack-bridge.md)
- [08 · Testing and performance](./internals/08_testing.md)

## Operations runbooks

- [Dev tunnel](./operations/dev-tunnel.md)
- [Two-computer testing](./operations/two-computer-test.md)
- [Live delivery check](./operations/live-check.md)
- [Email invites (PostHog)](./operations/email-invites.md)
- [Product analytics and error tracking (PostHog)](./operations/posthog-analytics.md)
- [Message files and storage](./operations/message-files.md)
- [Link previews](./operations/link-previews.md)
- [Slack app setup](./operations/slack-app.md)
- [Slack bridge operations](./operations/slack-bridge.md)
- [Packaged macOS app](./operations/packaged-app.md)
- [Production deploy](./operations/production-deploy.md)
- [Releases and auto-update](./operations/releases.md)
- [Restore Studio threads from a backup](./operations/studio-backups.md)
