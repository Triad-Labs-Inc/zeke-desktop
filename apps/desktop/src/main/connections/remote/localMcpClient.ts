import { Layer } from "effect";
import { type LocalServerClient, LocalServerClients } from "../local/LocalServers.ts";
import type { LocalServerTransport } from "../local/localServerTransport.ts";
import { openLocalMcpSession } from "./mcpSdk.ts";
import { readTools, responseOfAnswer } from "./remoteCalls.ts";

/** What a server on this computer lists and answers, read by the same rules as an app's. */
export const connectLocalServer = async (
  transport: LocalServerTransport,
  signal: AbortSignal,
  onToolsChanged: () => void,
  version: string,
): Promise<LocalServerClient> => {
  const session = await openLocalMcpSession({ transport, version, onToolsChanged, signal });
  return {
    listTools: async (listSignal) => (await readTools(session, listSignal)).tools,
    toolsMark: session.toolsMark,
    callTool: async (name, args, callSignal) => {
      const response = responseOfAnswer(await session.callTool(name, args, callSignal));
      if (response === undefined) throw new Error("local_server_answer_unreadable");
      return response;
    },
  };
};

export const localServerClients = (version: string) =>
  Layer.succeed(
    LocalServerClients,
    LocalServerClients.of({
      connect: (transport, signal, onToolsChanged) =>
        connectLocalServer(transport, signal, onToolsChanged, version),
    }),
  );
