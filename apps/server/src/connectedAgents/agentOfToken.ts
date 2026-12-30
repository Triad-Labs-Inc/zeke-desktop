import { type AgentConnection, findAgentConnectionByToken } from "@zeke/db";
import { Effect } from "effect";
import { hashOneTimeValue } from "../oneTimeValues.ts";
import { mcpResourceOf } from "./agentAddresses.ts";

/** Whose live connection a bearer token is, and the scopes it was given. */
export interface AgentOfToken {
  readonly connection: AgentConnection;
  readonly scopes: ReadonlyArray<string>;
}

/**
 * The one way from a token an app sends to a connection. Fails with
 * `NoAgentConnection` for a token that is unknown, expired, ended, or for
 * another server. The scopes say what the app asked for, never what it may
 * do: that is `connection.canSend` and `canEdit`, and `findAgentWorkspace`.
 */
export const findAgentOfToken = (bearer: string, publicOrigin: string) =>
  hashOneTimeValue(bearer).pipe(
    Effect.flatMap((tokenHash) =>
      findAgentConnectionByToken({ tokenHash, resource: mcpResourceOf(publicOrigin) }),
    ),
  );
