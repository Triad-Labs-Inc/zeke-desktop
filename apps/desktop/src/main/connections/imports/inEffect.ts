import type { FoundServer } from "./agentSetups.ts";

/** The server that a name stands for, and whether it is off. */
export interface InEffect {
  /** `null` when nothing that was read describes it. */
  readonly server: FoundServer | null;
  /** `null` when a file that couldn't be read may say so. */
  readonly isOff: boolean | null;
}

/**
 * What one agent makes of `servers`, which are in its order (`AgentSetups`) and all count where it
 * works: by `nameMark`, the last place that describes a server has it. One that only says on or
 * off changes the server before it. Of one past its file's limit it is only known that it has the
 * name, so then no server is given for it, and none for a name that an unread file may have.
 *
 * OpenCode 1.x goes on with a server's "off" where a later place describes it without a word on
 * that, and 2.x doesn't. Zeke can't tell which one it is, so there it stays off. Codex merges the
 * places, so nothing is known of a server after a file there that couldn't be read.
 */
export const inEffect = (servers: ReadonlyArray<FoundServer>): ReadonlyMap<string, InEffect> => {
  const names = new Map<string, InEffect>();
  for (const server of servers) {
    const before = names.get(server.nameMark);
    const isOffBefore =
      server.provider === "opencode" && before !== undefined ? before.isOff : false;
    const isMergedWithUnread = server.provider === "codex" && before?.isOff === null;
    names.set(
      server.nameMark,
      server.unread === "file" || isMergedWithUnread
        ? { server: null, isOff: null }
        : server.described === null && server.unread === null
          ? { server: before?.server ?? null, isOff: server.isOff === true }
          : {
              server: server.unread === null ? server : null,
              isOff: server.isOff ?? isOffBefore,
            },
    );
  }
  return names;
};
