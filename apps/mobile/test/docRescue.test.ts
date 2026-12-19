import { docMaxUpdateBytes, docSyncNoticesOf, docUploadWithinMillis } from "@zeke/doc-sync";
import { mobileDocLiveSocketUrl } from "../src/lib/docKindsRoutes.ts";
import { describe, expect, it } from "vitest";
import type { ApiResult } from "../src/lib/apiClient.ts";
import { type DocRescueOptions, saveRescueCopy } from "../src/lib/docRescue.ts";
import type { Doc, DocDeleted } from "../src/lib/wire.ts";
import { fakeDocSockets, helloFrame } from "./docFakes.ts";
import { acmeWorkspace, fakeClock, settle } from "./fakes.ts";

const serverOrigin = "https://work.zeke.so";
const notices = docSyncNoticesOf("doc", "phone");
const copyId = "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";

const copy: Doc = {
  _tag: "Doc",
  kind: "doc",
  spaceId: null,
  id: copyId,
  title: "Plans (copy)",
  ownerId: "adaUser01",
  ownerName: "Ada",
  isOwner: true,
  isShared: false,
  hasPublicLink: false,
  role: "edit",
  folderId: null,
  sharedChannelIds: [],
  sharedChannels: [],
  sharedPeople: [],
  formatVersion: 1,
  createdAt: "2026-12-12T10:00:00.000Z",
  updatedAt: "2026-12-12T10:00:00.000Z",
  editedAt: "2026-12-12T10:00:00.000Z",
};

const setup = (
  api: {
    readonly create?: () => Promise<ApiResult<Doc>>;
    readonly remove?: () => Promise<ApiResult<DocDeleted>>;
  } = {},
  bytes = Uint8Array.from([1, 2, 3]),
) => {
  const clock = fakeClock();
  const sockets = fakeDocSockets();
  const created: Array<{ token: string; workspaceId: string; title: string | undefined }> = [];
  const deleted: Array<string> = [];
  const options: DocRescueOptions = {
    api: {
      createDoc: (token, workspaceId, request) => {
        created.push({ token, workspaceId, title: request?.title });
        return api.create?.() ?? Promise.resolve({ ok: true, value: copy });
      },
      deleteDoc: (_token, _workspaceId, docId) => {
        deleted.push(docId);
        return (
          api.remove?.() ?? Promise.resolve({ ok: true, value: { _tag: "DocDeleted", id: docId } })
        );
      },
    },
    openSocket: sockets.openSocket,
    setTimer: clock.setTimer,
    serverOrigin,
    token: "session-secret",
    workspaceId: acmeWorkspace.id,
    title: "Plans",
    bytes,
    notices,
  };
  return { clock, sockets, created, deleted, options };
};

describe("saving unsent doc edits as a copy", () => {
  it("creates the copy, uploads the edits in one update, and answers it once the room stored them", async () => {
    const context = setup();
    const answer = saveRescueCopy(context.options);
    await settle();
    expect(context.created).toEqual([
      { token: "session-secret", workspaceId: acmeWorkspace.id, title: "Plans (copy)" },
    ]);
    const socket = context.sockets.last();
    expect(socket.url).toBe(mobileDocLiveSocketUrl(serverOrigin, acmeWorkspace.id, copyId));
    socket.open();
    socket.receive(helloFrame("edit"));
    expect(socket.sentFrames()).toEqual([
      { kind: "Update", clientSeq: 1, update: Uint8Array.from([1, 2, 3]) },
    ]);
    socket.receive({ kind: "Ack", clientSeq: 1 });
    expect(await answer).toEqual({ status: "done", value: copy });
    expect(socket.closedWith).toBe(1000);
    expect(context.deleted).toEqual([]);
    expect(context.clock.pending()).toBe(0);
  });

  it("refuses a copy too large for one frame without creating anything", async () => {
    const context = setup({}, new Uint8Array(docMaxUpdateBytes + 1));
    expect(await saveRescueCopy(context.options)).toEqual({
      status: "error",
      message: notices.copyTooLarge,
    });
    expect(context.created).toEqual([]);
  });

  it("deletes the copy again when the room refuses the upload", async () => {
    const context = setup();
    const answer = saveRescueCopy(context.options);
    await settle();
    const socket = context.sockets.last();
    socket.open();
    socket.receive(helloFrame("view"));
    expect(await answer).toEqual({ status: "error", message: notices.copyFailed });
    expect(context.deleted).toEqual([copyId]);
    expect(socket.closedWith).toBe(1000);
  });

  it("deletes the copy again when the socket closes or the time runs out", async () => {
    const closed = setup();
    const closedAnswer = saveRescueCopy(closed.options);
    await settle();
    closed.sockets.last().drop(1006);
    expect(await closedAnswer).toEqual({ status: "error", message: notices.copyFailed });
    expect(closed.deleted).toEqual([copyId]);

    const slow = setup();
    const slowAnswer = saveRescueCopy(slow.options);
    await settle();
    slow.sockets.last().open();
    await slow.clock.advance(docUploadWithinMillis);
    expect(await slowAnswer).toEqual({ status: "error", message: notices.copyFailed });
    expect(slow.deleted).toEqual([copyId]);
    expect(slow.sockets.last().closedWith).toBe(1000);
  });

  it("answers calmly when creating, uploading or deleting throws", async () => {
    const createFails = setup({
      create: () => Promise.resolve({ ok: false, error: { kind: "server", status: 500 } }),
    });
    expect(await saveRescueCopy(createFails.options)).toEqual({
      status: "error",
      message: notices.copyFailed,
    });
    expect(createFails.sockets.sockets).toEqual([]);

    const createThrows = setup({ create: () => Promise.reject(new Error("boom")) });
    expect(await saveRescueCopy(createThrows.options)).toEqual({
      status: "error",
      message: notices.copyFailed,
    });

    const socketThrows = setup({ remove: () => Promise.reject(new Error("boom")) });
    const options: DocRescueOptions = {
      ...socketThrows.options,
      openSocket: () => {
        throw new Error("no socket");
      },
    };
    expect(await saveRescueCopy(options)).toEqual({ status: "error", message: notices.copyFailed });
    expect(socketThrows.deleted).toEqual([copyId]);
    expect(socketThrows.clock.pending()).toBe(0);
  });
});
