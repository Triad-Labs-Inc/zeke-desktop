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
    keepOnlyChannels: (workspaceId: string, kept: ReadonlyArray<string>) => {
      done.push(`keep channels ${workspaceId}: ${kept.join(",")}`);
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
    // A list of the channels to keep, still to be done (a skipped save):
    // it never names a hidden conversation, which stays readable.
    pending.noteChannelList(ada, engine, new Set(["general"]));
    expect(pending.isHidden(ada, engine, "hidden")).toBe(true);
    expect(pending.isHiddenConversationGone(ada, engine, "hidden")).toBe(false);
    // The server's conversations out of the list, without it: it goes.
    pending.keepOnlyChannels(ada, engine, new Set(["general"]), new Set(["other"]));
    expect(pending.isHiddenConversationGone(ada, engine, "hidden")).toBe(true);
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
    pending.removeWorkspace(ada, compilers);
    // A channel list that names #design again.
    const channels = new Set(["general", "design"]);
    pending.noteChannelList(ada, engine, channels);
    expect(pending.isHidden(ada, engine, "design")).toBe(false);
    // What the list leaves out is hidden at once, before it is saved.
    expect(pending.isHidden(ada, engine, "lounge")).toBe(true);
    pending.channelListSaved(ada, engine, channels);
    expect(pending.isHidden(ada, engine, "lounge")).toBe(false);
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
    const newer = new Set(["general"]);
    pending.noteChannelList(ada, engine, older);
    pending.noteChannelList(ada, engine, newer);
    pending.channelListSaved(ada, engine, older);
    expect(pending.isHidden(ada, engine, "design")).toBe(true);
    const { done, file } = recordingFile();
    pending.apply(ada, file, { removed: false });
    expect(done).toEqual(["keep channels engine: general"]);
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
