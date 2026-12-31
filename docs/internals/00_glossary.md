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
- **doc**: A collaborative document in a workspace with one owner — prose (`doc`), deck/Slides (`slides`), workbook/Sheets (`sheets`), or whiteboard (`whiteboard`). With no Space and no access list entries it is Private (only its owner, not even workspace owners or admins); prose docs outside a Space can also be shared per person or named channel as `view`, `comment`, or `edit`, or given a read-only public link.
- **Space**: A shared collection of docs, decks, workbooks, and whiteboards in a workspace where each member's Space role (`view`, `comment`, `edit`) governs every document inside. It is just its creator's until they add people. Spaces are the only way to share anything but a prose doc.
- **Personal**: How the apps show a person's own docs outside any Space, the ones they shared one by one included: as the first Space in their list. It is not a `spaces` row, so it has no members, name, or role to change. **Private** describes who can open a doc, never where it is.
- **doc room**: One Durable Object per doc (`DocRoom`) holding the doc's authoritative editing copy and its editors' WebSockets; separate from the workspace room.
- **doc folder**: A person's own one-level folder for their own docs in one workspace, private to them.
- **Space folder**: A one-level folder in a Space, shared by everyone in it and managed by its editors.
- **Studio / runner / harness / project / worktree**: **Agentic Studio** is the desktop app's local AI workspace, backed by an authoritative per-`(accountId, workspaceId)` SQLite store (`apps/desktop/src/main/studio/store/`). A single Electron utility process (**runner**, `apps/desktop/src/runner/`) drives user-installed local **harnesses** (`claude-code`, `codex`, `antigravity`, `opencode`, `pi`) with 4-tier sticky permissions and silent document checkpoints. A Studio **project** can link the person's folders or Git checkouts (**repos** in the UI, `codebase` in code); a coding thread works in a Git **worktree** of its own (**own copy** in the UI) inside Studio's storage and can commit, push, open PRs, and merge via the user's own `git` and `gh` sign-ins. UI copy stays calm and plain (Task, Working, Summary — never internal jargon).
- **Zeke Sync**: The Slack app bridging chosen Slack channels and opted-in personal DMs with a workspace. Never refer to it as "Zeke".
- **Keep messages**: Workspace-level and per-channel message retention (`forever`, or `7d` to `2y`); older messages are deleted for everyone by the server's hourly sweep.
- **connected agent / connection**: An app outside Zeke, such as Claude Code or ChatGPT, that a person let use Zeke as them. The **connection** is that person's saved answer for one app: which workspaces, whether it may send messages and edit Spaces and Personal, and which DMs it may read. One person has at most one live connection per app; connecting again after a disconnect makes a new one.
- **custom emoji**: Workspace-owned `:name:` images stored in R2 (uploaded or imported once from Slack).
- **stage**: One deployed copy of the Alchemy Stack (`prod` is the only stage with PlanetScale Postgres and `https://work.zeke.so`).
- **release / feed / release notes**: Signed, notarized macOS builds uploaded to R2 by a `v<version>` tag, discovered via `latest-mac.yml` at `/download`, paired with `release-notes/<version>.md`. When `apps/mobile/` changed since the previous tag, the same workflow also triggers EAS iOS (TestFlight) and Android (Play Internal AAB) builds.
