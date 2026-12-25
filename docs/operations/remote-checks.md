# Remote checks

`pnpm remote check` runs `pnpm check` split over several short-lived machines at
[Boat](https://boat.dev), and prints each part's result with the output of those that fail.
`pnpm remote <command>`, such as `pnpm remote pnpm --filter @zeke/server test`, runs one command on
one machine and gives back its output and exit code. Both send the worktree as it is, uncommitted
changes included.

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

Do not send commands that change files (`pnpm format`, `pnpm db:generate`), since nothing is copied
back, or `electron-check`, `alchemy`, and packaging. A command is stopped after six minutes.

## What it guarantees

- **No secrets go along.** Your unpushed code does go to Boat. Ignored files do not, machines are
  made without the Boat account's stored secrets, and a file that is not on GitHub yet and is named
  like a secret stops the command.
- **Nothing stays on.** Every job sets the machine's own off-timer at Boat: at most eight minutes
  while it works, one minute when it ends. It holds even if this computer goes to sleep or the
  command is killed. A stopped machine costs nothing, and Boat keeps its disk for at least 14 days.
- **It says when it cannot.** At the daily limit, without credit, or when Boat does not answer, the
  command runs here instead, one at a time and at low priority, with the reason on one line. The daily
  limit is an estimate checked before a command starts; a check that is already running finishes.

A machine that gets stuck is deleted, and its job starts over once on another.
