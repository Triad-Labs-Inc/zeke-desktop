import { Context, type Effect } from "effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import type { HttpServerResponse } from "effect/http/HttpServerResponse";

/**
 * Connected agents: apps such as Claude Code and ChatGPT that a person lets
 * into Zeke through OAuth. The service is made in `connectedAgentsService.ts`;
 * switched off (`connectedAgentsSwitch.ts`) it has no routes, so a request
 * falls through to what the server answers for an address it does not know.
 */
export interface ConnectedAgentsService {
  /** What answers `method` at `pathname`, or `undefined` when it is not theirs. */
  readonly route: (
    method: string,
    pathname: string,
  ) => Effect.Effect<HttpServerResponse, never, HttpServerRequest> | undefined;
}

const none: ConnectedAgentsService = { route: () => undefined };

/** Off unless `serverRuntime.ts` provides it. */
export const ConnectedAgents = Object.assign(
  Context.Reference<ConnectedAgentsService>("@zeke/server/ConnectedAgents", {
    defaultValue: () => none,
  }),
  { none },
);
