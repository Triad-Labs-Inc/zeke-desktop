# Remote checks

`pnpm remote check` runs `pnpm check` split over several short-lived machines at
[Boat](https://boat.dev), and `pnpm remote <command>` runs one command on one. Both send the worktree
as it is, uncommitted changes included, and give back the command's own output and exit code.

This is optional and off in every clone. While it is off, both commands run on your own computer and
nothing is contacted. The code is in `packages/remote`.

## Turning it on

You need the `boat` command line tool, signed in to an account of your own that you pay for. Then:

```sh
pnpm remote on        # at most about $2 a day; `pnpm remote on 5` for $5
pnpm remote status    # machines, today's estimated cost, what is left at Boat
pnpm remote off       # stops using them and deletes them
```

The choice, the machines' ids and the day's hours are kept in `~/.config/zeke-remote`, shared by every
worktree on the computer. `maxMachines` in `config.json` there is the most machines to make (8).

## What to send

A full check, a package's whole test suite, or a full build. One test file, a type check or a lint
usually ends sooner on your own computer than a machine takes to receive the code.

These stay on your own computer: commands that change files (`pnpm format`, `pnpm db:generate`), since
nothing is copied back, and `electron-check`, `alchemy`, and packaging. A command may take six minutes.

## What it guarantees

- **Nothing private leaves.** Machines are made without the Boat account's stored secrets. Ignored
  files are never sent, and a new file whose name looks like a secret stops the command.
- **Nothing stays on.** Every job sets the machine's own off-timer at Boat: eleven minutes when it
  starts, one minute when it ends. It holds even if this computer goes to sleep or the command is
  killed. A stopped machine costs nothing, and Boat keeps its disk for at least 14 days.
- **It says when it cannot.** At the daily limit, without credit, or when Boat does not answer, the
  command runs here instead, one at a time and at low priority, with the reason on one line. The daily
  limit is an estimate checked before a command starts; a check that is already running finishes.

A machine that gets stuck is deleted, and its job starts over once on another.
