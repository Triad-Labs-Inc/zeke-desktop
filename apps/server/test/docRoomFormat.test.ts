import { docMediaFormatVersion } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { describe, expect, it } from "vitest";
import { docId, frame, makeRoom, start, typed, workspaceId } from "./testDocRoom.ts";

/**
 * A doc room hearing its doc's stored format rose (`formatVersionChanged`,
 * after a first image or link preview): older connections get a fresh
 * `Hello`, so an app that cannot read the new format turns read-only at
 * once, and the room never lowers it again on a stale connect or check.
 */

const raised = { workspaceId, docId, formatVersion: docMediaFormatVersion };

const hello = (role: "view" | "comment" | "edit", formatVersion: number) => ({
  kind: "Hello",
  protocolVersion: 1,
  role,
  formatVersion,
  maxDocBytes: docMaxEncodedBytes,
});

describe("a doc's stored format rising", () => {
  it("tells every older connection with a fresh Hello and keeps the format", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s-ada" });
    const vic = room.connect("view", { userId: "vic", sessionId: "s-vic" });
    ada.frames.length = 0;
    vic.frames.length = 0;

    expect(room.core.formatVersionChanged(raised)).toBe(true);
    expect(ada.frames).toEqual([hello("edit", docMediaFormatVersion)]);
    expect(vic.frames).toEqual([hello("view", docMediaFormatVersion)]);
    expect(ada.current()?.formatVersion).toBe(docMediaFormatVersion);
    expect(room.storage.readMeta()?.formatVersion).toBe(docMediaFormatVersion);

    // Heard again: nothing new to say.
    ada.frames.length = 0;
    expect(room.core.formatVersionChanged(raised)).toBe(true);
    expect(ada.frames).toEqual([]);
  });

  it("keeps the raised format against a connect or a check read before the raise", () => {
    const room = makeRoom();
    room.connect("edit", { userId: "ada", sessionId: "s-ada" });
    room.core.formatVersionChanged(raised);
    const late = room.connect("edit", { userId: "bram", sessionId: "s-bram", now: start + 1 });
    expect(late.frames[0]).toEqual(hello("edit", docMediaFormatVersion));
    expect(room.storage.readMeta()?.formatVersion).toBe(docMediaFormatVersion);

    late.frames.length = 0;
    room.core.check(
      {
        userId: "bram",
        sessionId: "s-bram",
        sessionExpiresAt: start + 60 * 60_000,
        role: "edit",
        readAtMicros: start + 5,
        formatVersion: 1,
      },
      start + 5,
    );
    expect(late.frames).toEqual([]);
    expect(late.current()?.formatVersion).toBe(docMediaFormatVersion);
  });

  it("raises the format from a check that read it", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s-ada" });
    ada.frames.length = 0;
    room.core.check(
      {
        userId: "ada",
        sessionId: "s-ada",
        sessionExpiresAt: start + 60 * 60_000,
        role: "edit",
        readAtMicros: start + 10,
        formatVersion: docMediaFormatVersion,
      },
      start + 10,
    );
    expect(ada.frames).toEqual([hello("edit", docMediaFormatVersion)]);
    expect(room.storage.readMeta()?.formatVersion).toBe(docMediaFormatVersion);
  });

  it("changes nothing for a room of another doc, an empty room or a deleted doc", () => {
    const empty = makeRoom();
    expect(empty.core.formatVersionChanged(raised)).toBe(false);
    expect(empty.storage.readMeta()).toBeUndefined();

    const room = makeRoom();
    const ada = room.connect("edit");
    ada.frames.length = 0;
    expect(
      room.core.formatVersionChanged({
        ...raised,
        docId: "44444444-4444-4444-8444-444444444444",
      }),
    ).toBe(false);
    expect(ada.frames).toEqual([]);

    room.core.docDeleted();
    expect(room.core.formatVersionChanged(raised)).toBe(false);
  });

  it("still relays edits to a connection after its format rose", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s-ada" });
    const bram = room.connect("edit", { userId: "bram", sessionId: "s-bram" });
    room.core.formatVersionChanged(raised);
    bram.frames.length = 0;
    const { update } = typed("Hello");
    room.core.receive(ada, frame({ kind: "Update", clientSeq: 1, update }), start + 1);
    expect(bram.frames).toEqual([{ kind: "Update", clientSeq: 0, update }]);
  });
});
