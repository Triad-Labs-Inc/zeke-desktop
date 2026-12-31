import { Config, Effect, Option } from "effect";
import type { ConnectedDatabaseKind } from "../serverDatabase.ts";

/**
 * The one switch of connected agents, `CONNECTED_AGENTS`: `off` leaves every
 * address of theirs the plain 404 of an address that does not exist. It is
 * no secret. Unset, it is off in production and on everywhere else; any
 * value but `on` or `off` stops the start. How to flip it:
 * `docs/operations/production-deploy.md`.
 */
export const connectedAgentsConfigName = "CONNECTED_AGENTS";

/** Whether connected agents are on, from {@link connectedAgentsConfigName}'s value. */
export const connectedAgentsOnOf = (
  value: Option.Option<string>,
  kind: ConnectedDatabaseKind,
): Effect.Effect<boolean> => {
  const word = Option.getOrElse(value, () => "")
    .trim()
    .toLowerCase();
  if (word === "") {
    return Effect.succeed(kind !== "production");
  }
  if (word === "on" || word === "off") {
    return Effect.succeed(word === "on");
  }
  return Effect.die(new Error(`${connectedAgentsConfigName} must be on or off.`));
};

/** Reads the switch of a Worker with a database of `kind`. */
export const readConnectedAgentsOn = (kind: ConnectedDatabaseKind) =>
  Config.option(Config.String(connectedAgentsConfigName)).pipe(
    Effect.flatMap((value) => connectedAgentsOnOf(value, kind)),
  );
