# Checking live delivery against the local Worker

`apps/server/checks/liveCheck.ts` drives the real live routes, the real
room (a Durable Object) and the real local runtime, end to end, the way
the tests cannot: the tests run the room's rules as pure functions and the
routes against recording rooms. Run it after changing anything in
`apps/server/src/live`, `Rooms.ts`, `tellRooms.ts` or `liveRoutes.ts`.

## What it proves

- Three people join one workspace through the routes, open the live
  WebSocket, and each gets `Hello`. Their sockets ping every
  `liveHeartbeatSeconds`, as the app does; one more socket of Ada's never
  pings, like a laptop that went to sleep.
- A message in general reaches all three; a message in a private channel,
  and typing there, reach only the people in it. No notice carries a
  message's text.
- The same holds after every socket stayed idle (only pinging, which the
  runtime answers without the room) long enough for the runtime to evict
  the room, so the room rebuilt itself from the sockets'
  attachments and its storage, and `ping` is still answered while it
  sleeps.
- With at least 90 idle seconds (three heartbeats), the room closes the
  socket that never pinged with `4002` when it next sweeps (a new
  connection makes it sweep), and keeps the sockets that ping. With fewer,
  that step prints `SKIP`.
- A check answers 200 and sends the checked socket a fresh `Hello`.
- An `Away` followed at once by an `Active` from one socket tells the
  others only that the person is away: the room ignores a second state
  change within `liveStateChangeIntervalSeconds`.
- Removing someone closes their socket with
  `4001` and tells the others they went offline. The removal's notes are
  read and the room told in the Worker's background work, so this also
  proves that work runs after the route answered.

It prints `PASS` for each step and `RESULT: every check passed` at the end.
It creates its users through Better Auth's internal adapter, as the tests
do, and deletes everything it made, even when a step fails.

## Running it

1. Start the database and apply the migrations: `pnpm db:up`, then
   `pnpm db:migrate`.
2. In one terminal, run the Worker: `pnpm alchemy dev`. It needs an Alchemy
   profile signed in to Cloudflare and Infisical.
3. In another terminal, from the repository root:

   ```sh
   pnpm --filter @zeke/server live:check
   ```

   The optional argument is how long the sockets stay idle (pinging, but
   sending nothing else), in seconds, 30 by default. Pass at least 90 to
   prove the heartbeat sweep. If the room was not evicted in that time,
   the check still passes but proves less; try 120.

4. Stop `alchemy dev` when you are done.

The room logs "A room woke up with N open connections." when it starts
with sockets already open, which only happens after an eviction. That line
is at debug level, which `alchemy dev` does not print. To see it, change
`Effect.logDebug` to `Effect.log` for that line in
`apps/server/src/live/Room.ts` for the run, and change it back after.

Under `alchemy dev`, a closed socket's `close` event can arrive about ten
seconds after the room closed it, when the local runtime ends the
connection; the script waits up to fifteen seconds for it.
