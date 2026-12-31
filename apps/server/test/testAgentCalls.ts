import { assert } from "@effect/vitest";
import { localServerOrigin } from "@zeke/shared";
import { Effect } from "effect";
import type { Ada } from "./testAgentSignIn.ts";
import { readJson } from "./testConnectedAgents.ts";

/** Calls to `/mcp` as an app makes them, over the Worker's own handler. */

type Fetches = Pick<Ada, "fetch">;

/** What the server gives its tools, for a call past `/mcp`. */
export const depsOf = ({
  database,
  rooms,
  sending,
  services,
}: Pick<Ada, "database" | "rooms" | "sending" | "services">) => ({
  database,
  sending,
  origin: localServerOrigin,
  readSnapshot: rooms.docRooms.readSnapshot,
  services,
});

export const postMcp = (
  { fetch }: Fetches,
  token: string | undefined,
  message: unknown,
  headers: Record<string, string> = {},
) =>
  fetch("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: typeof message === "string" ? message : JSON.stringify(message),
  });

export const toolCall = (name: string, input: object, id = 1) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: input },
});

/** A request as `answerMcp` takes one, with its body apart. */
export const mcpRequest = () =>
  new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
  });

const objectOf = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null ? { ...value } : {};

export const listOf = (value: unknown): ReadonlyArray<Readonly<Record<string, unknown>>> =>
  Array.isArray(value) ? value.map(objectOf) : [];

/** What a tool answered: its words, whether it refused, and its data when it did not. */
export const toolAnswerOf = (result: unknown) => {
  const { content, isError } = objectOf(result);
  const text = String(listOf(content)[0]?.["text"]);
  const refused = isError === true;
  return { text, refused, data: refused ? {} : objectOf(JSON.parse(text)) };
};

export const callTool = (server: Fetches, token: string, name: string, input: object) =>
  Effect.gen(function* () {
    const answer = yield* postMcp(server, token, toolCall(name, input));
    assert.strictEqual(answer.status, 200, name);
    return toolAnswerOf((yield* readJson(answer))["result"]);
  });
