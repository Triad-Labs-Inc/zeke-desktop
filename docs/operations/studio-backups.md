# Restore Studio threads from a backup

Zeke copies each open workspace's Studio database once a day, a minute after it starts or within the hour after that, and keeps the last seven copies. They hold threads, runs, projects, and settings. They do not hold the files in the library, thread folders, or worktrees.

- Queued background runs waiting on a provider usage limit (`held_runs`) are cleared from each copy so restoring a backup never replays work that already finished.
- Deleted threads remain in existing dated copies until those copies age out (after seven daily copies for that workspace) or the account is removed.

The database's name is `<account>-<workspace>.sqlite`, and a copy has the date (UTC) before `.sqlite`. In the installed app on macOS:

- databases: `~/Library/Application Support/Zeke/studio/`
- copies: `~/Library/Application Support/Zeke/studio-backups/`

To restore one:

1. Quit Zeke.
2. Move `<name>.sqlite` and any `<name>.sqlite-wal` and `<name>.sqlite-shm` out of `studio/`. A leftover `-wal` file would damage the restored copy.
3. Copy `<name>.<date>.sqlite` into `studio/` as `<name>.sqlite`.
4. Open Zeke.
