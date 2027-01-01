import type { ConnectionServer, StudioProvider } from "@zeke/shared";
import type { NativeConnectionDuplicate } from "../../../connectionImportsIpc.ts";
import type { FoundServer } from "./agentSetups.ts";
import { sourceOf } from "./importCandidates.ts";
import { isSameServer } from "./importedServer.ts";
import { inEffect } from "./inEffect.ts";

/**
 * Which of a thread's apps its agent also has by itself: calls made that way don't go through
 * Zeke's rules, and the person should know. It only tells. By address, or command and
 * arguments; a name proves nothing. `servers` are those that count in the thread's folder,
 * weakest place first (`AgentSetups`). What a file may say that couldn't be read doesn't count: a
 * notice too many is better than one too few.
 */
export const nativeDuplicatesOf = (
  provider: StudioProvider,
  connections: ReadonlyArray<{
    readonly connectionId: string;
    readonly server: ConnectionServer;
  }>,
  servers: ReadonlyArray<FoundServer>,
): ReadonlyArray<NativeConnectionDuplicate> => {
  const read = servers.filter((one) => one.provider === provider && one.unread !== "file");
  const own = [...inEffect(read).values()].flatMap(({ server, isOff }) =>
    isOff === true || server === null ? [] : [{ ...server, isOff }],
  );
  return connections.flatMap(({ connectionId, server }) =>
    own
      .filter(({ described }) => described !== null && isSameServer(described, server))
      .map((one) => ({ connectionId, source: sourceOf(one) })),
  );
};
