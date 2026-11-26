import { Config } from "effect";

/**
 * The Zeke server the app talks to. Set `ZEKE_SERVER_URL` to point the app
 * somewhere else. The default is the local Worker from `alchemy dev`, which
 * listens on port 1337 (see `apps/server/src/Server.ts`). There is no
 * deployed server for the app yet.
 */
export const serverUrlConfig = Config.String("ZEKE_SERVER_URL").pipe(
  Config.withDefault("http://localhost:1337"),
);
