# Glossary

Shared domain vocabulary used across the codebase, docs, and UI.

- **workspace**: A team's space, like a Slack workspace. Every stored domain row belongs to one.
- **member**: A person in a workspace with role `owner`, `admin`, `member`, or `guest`.
- **guest**: An outside person restricted to channels they were explicitly added to; cannot create channels, browse public channels, create invites, or add agents, and may carry an access end date.
- **invite**: A one-use or multi-use workspace join code (stored SHA-256 hashed) shared as a copyable link or delivered via email.
- **channel**: A named conversation in a workspace (`public` or `private`). Every workspace has exactly one public `general` channel.
- **conversation**: Direct messages between one to nine people — a `channels` row of `kind = 'conversation'` with no name and a fixed participant set (`people_key`).
- **notes space**: A person's conversation with only themselves. Every active member has one.
- **room**: One Cloudflare Durable Object per workspace holding connected members' WebSockets and short-lived presence/typing state.
- **doc**: A rich-text document in a workspace with one owner. With no access list entries it is Private (only its owner, not even workspace owners or admins); each entry shares it with a person or a named channel as `view`, `comment`, or `edit`.
- **doc room**: One Durable Object per doc (`DocRoom`) holding the doc's authoritative editing copy and its editors' WebSockets; separate from the workspace room.
- **doc folder**: A person's own one-level folder for their own docs in one workspace, private to them.
- **agent / personal agent / task / runner / Jev**: Planned agent architecture — personal agents run on a user's own Claude Code or Codex install via the desktop `runner` process; the UI says Task, Working, and Summary; Jev is the small OpenRouter decision model choosing inline vs thread replies.
- **Zeke Sync**: The Slack app bridging chosen Slack channels and opted-in personal DMs with a workspace. Never refer to it as "Zeke".
- **Keep messages**: Workspace-level and per-channel message retention (`forever`, or `7d` to `2y`); older messages are deleted for everyone by the server's hourly sweep.
- **custom emoji**: Workspace-owned `:name:` images stored in R2 (uploaded or imported once from Slack).
- **stage**: One deployed copy of the Alchemy Stack (`prod` is the only stage with PlanetScale Postgres and `https://work.zeke.so`).
- **release / feed / release notes**: Signed, notarized macOS builds uploaded to R2 by a `v<version>` tag, discovered via `latest-mac.yml` at `/download`, paired with `release-notes/<version>.md`.
