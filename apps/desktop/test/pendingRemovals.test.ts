import { describe, expect, it } from "vitest";
import { makePendingRemovals } from "../src/main/cache/pendingRemovals.ts";

/**
 * The removals the cache could not do yet (`pendingRemovals.ts`), alone:
 * what reads leave out, what a newer list cancels, and what `apply` does
 * on the file.
 */

const ada = "ada";
const engine = "engine";
const compilers = "compilers";

/** A file that records the removals done on it, each one taking rows away. */
const recordingFile = () => {
  const done: Array<string> = [];
  const file = {
    keepOnlyWorkspaces: (kept: ReadonlyArray<string>) => {
      done.push(`keep workspaces ${kept.join(",")}`);
      return true;
    },
    forgetWorkspace: (workspaceId: string) => {
      done.push(`forget workspace ${workspaceId}`);
      return true;
    },
    forgetChannel: (workspaceId: string, channelId: string) => {
      done.push(`forget channel ${workspaceId}/${channelId}`);
      return true;
    },
    keepOnlyChannels: (
      workspaceId: string,
      kept: ReadonlyArray<string>,
      keptHidden?: ReadonlyArray<string>,
    ) => {
      const hidden = keptHidden === undefined ? "" : ` (hidden: ${keptHidden.join(",")})`;
      done.push(`keep channels ${workspaceId}: ${kept.join(",")}${hidden}`);
      return true;
    },
  };
  return { done, file };
};

describe("pending removals", () => {
  it("hide what they name until done, and wait for nothing once done", () => {
    const pending = makePendingRemovals();
    expect(pending.waits(ada)).toBe(false);
    pending.removeChannel(ada, engine, "design");
    pending.removeWorkspace(ada, compilers);
    expect(pending.waits(ada)).toBe(true);
    expect(pending.isHidden(ada, engine, "design")).toBe(true);
    expect(pending.isHidden(ada, engine, "general")).toBe(false);
    expect(pending.isHidden(ada, compilers)).toBe(true);
    expect(pending.isHidden("grace", engine, "design")).toBe(false);
    const { done, file } = recordingFile();
    const outcome = { removed: false };
    pending.apply(ada, file, outcome);
    expect(done).toEqual(["forget workspace compilers", "forget channel engine/design"]);
    expect(outcome.removed).toBe(true);
    // Rows were taken away: the log is still to be truncated.
    expect(pending.checkpointDue(ada)).toBe(true);
    expect(pending.waits(ada)).toBe(true);
    pending.checkpointDone(ada);
    expect(pending.checkpointDue(ada)).toBe(false);
    expect(pending.waits(ada)).toBe(false);
    expect(pending.isHidden(ada, engine, "design")).toBe(false);
  });

  it("leave a hidden conversation readable unless one names it or keeps only others", () => {
    const pending = makePendingRemovals();
    // A channel-list save records both the listed channels and the hidden DMs
    // to keep: one it names stays readable, one it leaves out is gone right away.
    pending.noteChannelList(ada, engine, new Set(["general"]), new Set(["kept-hidden"]));
    expect(pending.isHidden(ada, engine, "kept-hidden")).toBe(true);
    expect(pending.isHiddenConversationGone(ada, engine, "kept-hidden")).toBe(false);
    expect(pending.isHiddenConversationGone(ada, engine, "removed-hidden")).toBe(true);
    // The server's conversations out of the list, without it: it goes.
    pending.keepOnlyChannels(ada, engine, new Set(["general"]), new Set(["other"]));
    expect(pending.isHiddenConversationGone(ada, engine, "kept-hidden")).toBe(true);
    expect(pending.isHiddenConversationGone(ada, engine, "other")).toBe(false);
    // Taken away itself, or with its workspace.
    pending.keepOnlyChannels(ada, engine, new Set(["general"]));
    pending.removeChannel(ada, engine, "hidden");
    expect(pending.isHiddenConversationGone(ada, engine, "hidden")).toBe(true);
    pending.removeWorkspace(ada, compilers);
    expect(pending.isHiddenConversationGone(ada, compilers, "elsewhere")).toBe(true);
    expect(pending.isHiddenConversationGone("grace", engine, "hidden")).toBe(false);
  });

  it("are cancelled by a newer list that names what they remove, once it is saved", () => {
    const pending = makePendingRemovals();
    pending.removeChannel(ada, engine, "design");
    pending.removeChannel(ada, engine, "hidden-dm");
    pending.removeWorkspace(ada, compilers);
    // A channel list that names #design and hidden-dm again.
    const channels = new Set(["general", "design"]);
    const hidden = new Set(["hidden-dm"]);
    pending.noteChannelList(ada, engine, channels, hidden);
    expect(pending.isHidden(ada, engine, "design")).toBe(false);
    expect(pending.isHiddenConversationGone(ada, engine, "hidden-dm")).toBe(false);
    // What the list leaves out is hidden at once, before it is saved.
    expect(pending.isHidden(ada, engine, "lounge")).toBe(true);
    expect(pending.isHiddenConversationGone(ada, engine, "old-hidden")).toBe(true);
    pending.channelListSaved(ada, engine, channels, hidden);
    expect(pending.isHidden(ada, engine, "lounge")).toBe(false);
    expect(pending.isHiddenConversationGone(ada, engine, "old-hidden")).toBe(false);
    // Likewise for the workspaces.
    const workspaces = new Set([engine, compilers]);
    pending.noteWorkspaceList(ada, workspaces);
    expect(pending.isHidden(ada, compilers)).toBe(false);
    expect(pending.isHidden(ada, "other")).toBe(true);
    pending.workspaceListSaved(ada, workspaces);
    expect(pending.waits(ada)).toBe(false);
  });

  it("keep a list noted after the one saved: it is newer", () => {
    const pending = makePendingRemovals();
    const older = new Set(["general", "design"]);
    const olderHidden = new Set(["h-1", "h-2"]);
    const newer = new Set(["general"]);
    const newerHidden = new Set(["h-1"]);
    pending.noteChannelList(ada, engine, older, olderHidden);
    pending.noteChannelList(ada, engine, newer, newerHidden);
    pending.channelListSaved(ada, engine, older, olderHidden);
    expect(pending.isHidden(ada, engine, "design")).toBe(true);
    expect(pending.isHiddenConversationGone(ada, engine, "h-2")).toBe(true);
    const { done, file } = recordingFile();
    pending.apply(ada, file, { removed: false });
    expect(done).toEqual(["keep channels engine: general (hidden: h-1)"]);
    pending.keepOnlyChannels(ada, engine, new Set(["general"]));
    expect(pending.isHidden(ada, engine, "design")).toBe(true);
  });

  it("are all forgotten with the account's file", () => {
    const pending = makePendingRemovals();
    pending.removeWorkspace(ada, compilers);
    pending.markCheckpointDue(ada);
    pending.delete(ada);
    expect(pending.waits(ada)).toBe(false);
    expect(pending.checkpointDue(ada)).toBe(false);
  });
});
