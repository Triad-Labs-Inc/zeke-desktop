import { draftKeyOf as sharedDraftKeyOf } from "@zeke/shared/draftKeys";
import { describe, expect, it } from "vitest";
import {
  ChannelNotFound,
  type DraftPlace,
  FileNotFound,
  FileNotReady,
  FileTypeBlocked,
  filePieceSize,
  InvalidWorkspaceRequest,
  maxFileSize,
  NotSignedIn,
  storeMinPieceSize,
  TooManyOpenUploads,
  StoragePoolFull,
  TooManyUploads,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import {
  addNotice,
  type Attachment,
  attachmentsViewOf,
  type AttachmentsState,
  canRetryAttachment,
  canSendChosen,
  canSendDraft,
  draftKeyOf,
  draftOf,
  isUploadAging,
  isUsableStart,
  type NewAttachment,
  noAttachments,
  removalOutcome,
  sendableIds,
  sendReadiness,
  uploadedBytesOf,
  uploadRefreshAgeMillis,
  uploadsToRemove,
  withAdded,
  withAttachment,
  withBlocked,
  withDraft,
  withNeedsAddingAgain,
  withoutAttachment,
  withQueuedNow,
  withReread,
  withSendEnded,
  withUploadAgain,
} from "../src/main/attachments/attachmentLists.ts";
import {
  classifyUploadFailure,
  needsAddingAgainSentence,
  problemSentence,
} from "../src/main/attachments/uploadFailures.ts";
import { RequestNotEncoded, ServerUnreachable } from "../src/main/ServerApi.ts";

/** The rules of attachments (`attachmentLists.ts`), as pure functions. */

const place: DraftPlace = {
  accountId: "adaUserId0000000000000000000000a",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  channelId: "20000000-0000-4000-8000-000000000001",
  parentMessageId: null,
};

const noneLeftOut = { folders: 0, empty: 0, unreadable: 0, pastCap: 0 };

const newFile = (index: number, size = 100): NewAttachment => ({
  id: `attachment-${index}`,
  name: `file-${index}.txt`,
  size,
  kind: null,
  media: null,
  source: size > maxFileSize ? null : { kind: "bytes", bytes: new Uint8Array(size) },
});

type State = AttachmentsState<string>;

const added = (count: number, state: State = noAttachments) =>
  withAdded(
    state,
    place,
    Array.from({ length: count }, (_, index) => newFile(index)),
    noneLeftOut,
  );

describe("a draft's key", () => {
  it("is the window's draft key: one shared function (`@zeke/shared/draftKeys`)", () => {
    expect(draftKeyOf).toBe(sharedDraftKeyOf);
  });
});

describe("adding files", () => {
  it("takes at most 10 a message, counting the rest", () => {
    const first = added(11);
    let draft = draftOf(first.state, place);
    expect(draft.attachments).toHaveLength(10);
    expect(first.toUpload).toHaveLength(10);
    expect(draft.notice).toBe("A message holds up to 10 files. 1 was not added.");
    const second = added(3, first.state);
    draft = draftOf(second.state, place);
    expect(draft.attachments).toHaveLength(10);
    expect(second.toUpload).toHaveLength(0);
    expect(draft.notice).toBe("A message holds up to 10 files. 3 were not added.");
  });

  it("counts the files the preload knew to be past the cap with those over it", () => {
    const result = withAdded(
      noAttachments,
      place,
      Array.from({ length: 10 }, (_, index) => newFile(index)),
      { ...noneLeftOut, pastCap: 3 },
    );
    expect(draftOf(result.state, place).notice).toBe(
      "A message holds up to 10 files. 3 were not added.",
    );
  });

  it("keeps a file over the limit, counted toward the 10, never uploaded", () => {
    const result = withAdded(
      noAttachments,
      place,
      [newFile(1, maxFileSize + 1), newFile(2)],
      noneLeftOut,
    );
    const [large, small] = draftOf(result.state, place).attachments;
    expect(large).toMatchObject({
      status: "too-large",
      problem: "too-large",
      wantsPreview: false,
    });
    expect(small).toMatchObject({ status: "waiting", waitingFor: "turn" });
    expect(result.toUpload).toEqual(["attachment-2"]);
    if (large === undefined) throw new Error("No attachment");
    // One byte over 1 GiB reads 1.1 GB: sizes are decimal, the limit's
    // words are "1 GB" (`fileSizes.ts`).
    expect(problemSentence(large)).toBe("1.1 GB. The most is 1 GB.");
    // The window's tile adds Try again after it (`composerFiles.test.tsx` draws this sentence).
    expect(problemSentence({ ...large, status: "failed", problem: "upload-failed" })).toBe(
      "Upload failed.",
    );
    expect(problemSentence({ ...large, size: 1_400_000_000 })).toBe("1.4 GB. The most is 1 GB.");
  });

  it("keeps a program or an installer by its name as blocked: never uploaded, no Try again, Send off", () => {
    const result = withAdded(
      noAttachments,
      place,
      [
        { ...newFile(1), name: "setup.exe" },
        { ...newFile(2), name: "install.sh" },
        { ...newFile(3), name: "tool.zip" },
      ],
      noneLeftOut,
    );
    const draft = draftOf(result.state, place);
    const [exe, script, zipped] = draft.attachments;
    expect(exe).toMatchObject({
      status: "blocked",
      problem: "blocked",
      source: null,
      waitingFor: null,
      wantsPreview: false,
    });
    expect(script).toMatchObject({ status: "blocked", problem: "blocked" });
    // A zipped program still goes.
    expect(zipped).toMatchObject({ status: "waiting", waitingFor: "turn" });
    expect(result.toUpload).toEqual(["attachment-3"]);
    if (exe === undefined) throw new Error("No attachment");
    expect(problemSentence(exe)).toBe("Programs can't be sent.");
    expect(canRetryAttachment(exe)).toBe(false);
    expect(canSendDraft(draft)).toBe(false);
    expect(canSendChosen(draft, ["attachment-3"])).toBe(true);
  });

  it("turns an upload the server refused as a program's blocked, with nothing on the server", () => {
    const result = withAdded(noAttachments, place, [newFile(1)], noneLeftOut);
    const uploading = withAttachment(result.state, draftKeyOf(place), "attachment-1", (held) => ({
      ...held,
      status: "uploading",
      waitingFor: null,
      fileId: "30000000-0000-4000-8000-000000000001",
      startedAt: 1,
      piecesStored: 0,
    }));
    const blocked = withAttachment(uploading, draftKeyOf(place), "attachment-1", withBlocked);
    const [attachment] = draftOf(blocked, place).attachments;
    expect(attachment).toMatchObject({
      status: "blocked",
      problem: "blocked",
      fileId: null,
      startedAt: null,
      source: null,
    });
    if (attachment === undefined) throw new Error("No attachment");
    expect(canRetryAttachment(attachment)).toBe(false);
    expect(canSendDraft(draftOf(blocked, place))).toBe(false);
    // Its old upload's record is no draft's any more: the sweep may remove it.
    const record = {
      workspaceId: place.workspaceId,
      channelId: place.channelId,
      fileId: "30000000-0000-4000-8000-000000000001",
    };
    expect(uploadsToRemove([record], blocked, place.accountId, [])).toEqual([record]);
  });

  it("wants the window's preview for an image only", () => {
    const result = withAdded(
      noAttachments,
      place,
      [{ ...newFile(1), kind: "png" }, newFile(2)],
      noneLeftOut,
    );
    expect(draftOf(result.state, place).attachments.map((one) => one.wantsPreview)).toEqual([
      true,
      false,
    ]);
  });

  it.each([
    [
      0,
      { folders: 1, empty: 0, unreadable: 0, pastCap: 0 },
      "Folders and packages cannot be added.",
    ],
    [0, { folders: 0, empty: 1, unreadable: 0, pastCap: 0 }, "Empty files cannot be added."],
    [0, { folders: 0, empty: 0, unreadable: 2, pastCap: 0 }, "Zeke could not read 2 files."],
    [
      2,
      { folders: 1, empty: 0, unreadable: 1, pastCap: 0 },
      "A message holds up to 10 files. 2 were not added. Folders and packages cannot be added. Zeke could not read 1 file.",
    ],
    [0, noneLeftOut, null],
  ])("says what an add left out (%i over, %o)", (tooMany, leftOut, sentence) => {
    expect(addNotice(tooMany, leftOut)).toBe(sentence);
  });
});

/** `state` with attachment `id` uploaded, as the server completed it. */
const ready = (state: State, id: string): State =>
  withAttachment(state, draftKeyOf(place), id, (attachment) => ({
    ...attachment,
    status: "ready",
    file: {
      id: `file-of-${id}`,
      name: attachment.name,
      size: attachment.size,
      kind: null,
      width: null,
      height: null,
      hasPreview: false,
    },
  }));

describe("sending", () => {
  it("sends only the files the window showed that are still in the draft, in the draft's order", () => {
    const { state } = added(3);
    const draft = draftOf(state, place);
    expect(sendableIds(draft, ["attachment-2", "gone", "attachment-0"])).toEqual([
      "attachment-0",
      "attachment-2",
    ]);
  });

  it("waits for files still uploading, then is ready with them in order", () => {
    const { state } = added(2);
    const key = draftKeyOf(place);
    const sending = {
      clientMessageId: "message-1",
      text: "Look",
      attachmentIds: ["attachment-0", "attachment-1"],
      prepared: "prepared",
    };
    let next = withDraft(state, key, { ...draftOf(state, place), sending });
    expect(sendReadiness(draftOf(next, place)).kind).toBe("waiting");
    next = ready(ready(next, "attachment-1"), "attachment-0");
    const readiness = sendReadiness(draftOf(next, place));
    expect(readiness.kind === "ready" && readiness.files.map((file) => file.id)).toEqual([
      "file-of-attachment-0",
      "file-of-attachment-1",
    ]);
    const ended = withSendEnded(draftOf(next, place), true);
    expect(ended).toMatchObject({
      attachments: [],
      sending: null,
      sendEnded: { clientMessageId: "message-1", queued: true },
    });
  });

  it("ends a waiting send when one of its files fails or is removed", () => {
    const { state } = added(2);
    const key = draftKeyOf(place);
    const sending = {
      clientMessageId: "message-1",
      text: "",
      attachmentIds: ["attachment-0", "attachment-1"],
      prepared: "prepared",
    };
    const waiting = withDraft(state, key, { ...draftOf(state, place), sending });
    const failed = withAttachment(waiting, key, "attachment-1", (attachment) => ({
      ...attachment,
      status: "failed",
      problem: "upload-failed",
    }));
    expect(sendReadiness(draftOf(failed, place)).kind).toBe("ended");
    expect(canSendDraft(draftOf(failed, place))).toBe(false);
    const removed = withoutAttachment(waiting, key, "attachment-0");
    expect(draftOf(removed, place)).toMatchObject({
      sending: null,
      sendEnded: { clientMessageId: "message-1", queued: false },
    });
  });

  it("checks only the files a send names, and takes them out of the tray once queued", () => {
    const { state } = added(2);
    const failed = withAttachment(state, draftKeyOf(place), "attachment-0", (attachment) => ({
      ...attachment,
      status: "failed",
      problem: "upload-failed",
    }));
    const draft = draftOf(failed, place);
    // The failed file is left out of the send: it does not hold it up.
    expect(canSendChosen(draft, ["attachment-1"])).toBe(true);
    expect(canSendChosen(draft, ["attachment-0", "attachment-1"])).toBe(false);
    const queued = withQueuedNow(
      { ...draft, sendEnded: { clientMessageId: "before", queued: false } },
      ["attachment-1"],
    );
    expect(queued.attachments.map((attachment) => attachment.id)).toEqual(["attachment-0"]);
    expect(queued.sendEnded).toBeNull();
  });

  it("blocks Send for a file too large or failed, and for a send waiting already", () => {
    const { state } = added(1);
    expect(canSendDraft(draftOf(state, place))).toBe(true);
    const failed = withAttachment(state, draftKeyOf(place), "attachment-0", (attachment) => ({
      ...attachment,
      status: "failed",
      problem: "upload-failed",
    }));
    expect(canSendDraft(draftOf(failed, place))).toBe(false);
  });
});

describe("an upload's failures", () => {
  it.each([
    [new ServerUnreachable({ reason: "network" }), { kind: "wait", reason: "offline" }],
    [new ServerUnreachable({ reason: "timeout" }), { kind: "wait", reason: "offline" }],
    [new ServerUnreachable({ reason: "unavailable" }), { kind: "wait", reason: "offline" }],
    [
      new ServerUnreachable({ reason: "unexpected-answer" }),
      { kind: "failed", problem: "upload-failed" },
    ],
    [new NotSignedIn({ message: "" }), { kind: "wait", reason: "sign-in" }],
    [new TooManyUploads({ message: "" }), { kind: "wait", reason: "too-many" }],
    [new TooManyOpenUploads({ message: "" }), { kind: "failed", problem: "too-many-open" }],
    [new StoragePoolFull({ message: "" }), { kind: "failed", problem: "pool-full" }],
    [new FileNotFound({ message: "" }), { kind: "start-over" }],
    [new FileNotReady({ message: "" }), { kind: "start-over" }],
    [new ChannelNotFound({ message: "" }), { kind: "gone", what: "channel" }],
    [new WorkspaceNotFound({ message: "" }), { kind: "gone", what: "workspace" }],
    [new WorkspaceActionNotAllowed({ message: "" }), { kind: "failed", problem: "not-allowed" }],
    [new FileTypeBlocked({ message: "" }), { kind: "blocked" }],
    [new InvalidWorkspaceRequest({ message: "" }), { kind: "failed", problem: "upload-failed" }],
    [new RequestNotEncoded(), { kind: "failed", problem: "upload-failed" }],
  ] as const)("classifies %s", (failure, outcome) => {
    expect(classifyUploadFailure(failure)).toEqual(outcome);
  });
});

describe("the view", () => {
  it("counts the bytes the server holds, a piece at a time", () => {
    const { state } = withAdded(
      noAttachments,
      place,
      [newFile(1, 2 * filePieceSize + 3)],
      noneLeftOut,
    );
    const [attachment] = draftOf(state, place).attachments;
    if (attachment === undefined) throw new Error("No attachment");
    expect(uploadedBytesOf(attachment)).toBe(0);
    expect(uploadedBytesOf({ ...attachment, piecesStored: 2 })).toBe(2 * filePieceSize);
    expect(uploadedBytesOf({ ...attachment, piecesStored: 3 })).toBe(2 * filePieceSize + 3);
    expect(uploadedBytesOf({ ...attachment, status: "ready" })).toBe(2 * filePieceSize + 3);
  });

  it("lists only drafts that hold something, with the account's offline fact", () => {
    const { state } = added(1);
    const offline = { ...state, offline: new Set([place.accountId]) };
    const view = attachmentsViewOf(offline);
    expect(view.drafts).toHaveLength(1);
    expect(view.drafts[0]).toMatchObject({ offline: true, canSend: true, sending: null });
    const emptied = withoutAttachment(offline, draftKeyOf(place), "attachment-0");
    expect(attachmentsViewOf(emptied).drafts).toEqual([]);
  });
});

describe("the server's answer to a start", () => {
  it("is followed only for pieces the store takes, at most 8 MiB, as many as the size needs", () => {
    const size = 2 * filePieceSize + 3;
    expect(isUsableStart(size, { pieceSize: filePieceSize, pieces: 3 })).toBe(true);
    expect(isUsableStart(size, { pieceSize: storeMinPieceSize, pieces: 4 })).toBe(true);
    expect(isUsableStart(10, { pieceSize: filePieceSize, pieces: 1 })).toBe(true);
    // Too small for the store, too large to hold, or the wrong count.
    expect(isUsableStart(size, { pieceSize: storeMinPieceSize - 1, pieces: 4 })).toBe(false);
    expect(isUsableStart(size, { pieceSize: filePieceSize + 1, pieces: 3 })).toBe(false);
    expect(isUsableStart(size, { pieceSize: filePieceSize, pieces: 2 })).toBe(false);
    expect(isUsableStart(size, { pieceSize: filePieceSize, pieces: 4 })).toBe(false);
  });
});

/** An attachment whose file changed during its upload, failed with one piece on the server. */
const changed = (): Attachment => {
  const [attachment] = draftOf(added(1).state, place).attachments;
  if (attachment === undefined) throw new Error("No attachment");
  return {
    ...attachment,
    status: "failed",
    problem: "upload-failed",
    sourceStale: true,
    fileId: "old-upload",
    piecesStored: 1,
  };
};

describe("Try again on a file that changed", () => {
  it("starts a new upload of what the file holds now", () => {
    const source = { kind: "bytes", bytes: new Uint8Array(500) } as const;
    expect(withReread(changed(), { size: 500, source })).toMatchObject({
      status: "waiting",
      waitingFor: "turn",
      problem: null,
      size: 500,
      source,
      sourceStale: false,
      fileId: null,
      piecesStored: 0,
    });
  });

  it("is too large now when the file grew past the limit", () => {
    expect(withReread(changed(), { size: maxFileSize + 1, source: null })).toMatchObject({
      status: "too-large",
      problem: "too-large",
      size: maxFileSize + 1,
      source: null,
      fileId: null,
    });
  });

  it("stays failed, with nothing on the server, when no usable file is there", () => {
    expect(withReread(changed(), null)).toMatchObject({
      status: "failed",
      problem: "upload-failed",
      sourceStale: false,
      fileId: null,
    });
  });
});

/** A recorded open upload of `place`'s channel. */
const upload = (fileId: string) => ({
  workspaceId: place.workspaceId,
  channelId: place.channelId,
  fileId,
});

/** A file a queued message carries. */
const file = (id: string) => ({
  id,
  name: `${id}.txt`,
  size: 1,
  kind: null,
  width: null,
  height: null,
  hasPreview: false,
});

describe("uploads nothing will send", () => {
  it("are the recorded ones no draft of the account holds and no queued message carries", () => {
    const { state } = added(1);
    const drafted = withAttachment(state, draftKeyOf(place), "attachment-0", (attachment) => ({
      ...attachment,
      fileId: "in-a-draft",
    }));
    // Another account's draft says nothing of this one's uploads.
    const other = withAdded(
      drafted,
      { ...place, accountId: "graceUserId00000000000000000000g" },
      [newFile(9)],
      noneLeftOut,
    ).state;
    const elsewhere = withAttachment(
      other,
      draftKeyOf({ ...place, accountId: "graceUserId00000000000000000000g" }),
      "attachment-9",
      (attachment) => ({ ...attachment, fileId: "graces" }),
    );
    const records = ["in-a-draft", "queued", "refused-for-files", "graces", "left"].map(upload);
    const queue = [
      { files: [file("queued")], problem: null },
      { files: [file("refused-for-files")], problem: "files-gone" as const },
      { problem: null },
    ];
    expect(
      uploadsToRemove(records, elsewhere, place.accountId, queue).map((one) => one.fileId),
    ).toEqual(["refused-for-files", "graces", "left"]);
  });

  it.each([
    [new FileNotFound({ message: "" }), "done"],
    [new ChannelNotFound({ message: "" }), "done"],
    [new WorkspaceNotFound({ message: "" }), "done"],
    [new ServerUnreachable({ reason: "unexpected-answer" }), "wait"],
    [new ServerUnreachable({ reason: "network" }), "wait"],
    [new ServerUnreachable({ reason: "unavailable" }), "wait"],
    [new NotSignedIn({ message: "" }), "sign-in"],
  ] as const)("say what a failed removal means for its record (%o)", (failure, outcome) => {
    expect(removalOutcome(failure)).toBe(outcome);
  });
});

/** Attachment 0 of `state`, ready, its upload started on the server at `startedAt`. */
const started = (state: State, startedAt: number): Attachment => {
  const [first] = draftOf(
    withAttachment(ready(state, "attachment-0"), draftKeyOf(place), "attachment-0", (held) => ({
      ...held,
      fileId: "file-0",
      startedAt,
      piecesStored: 1,
      preview: new Uint8Array([1]),
      previewStored: true,
      width: 64,
      height: 48,
    })),
    place,
  ).attachments;
  if (first === undefined) throw new Error("No attachment");
  return first;
};

describe("an upload near the server's sweep", () => {
  it("is old enough to go again from `uploadRefreshAgeMillis` after it started", () => {
    const attachment = started(added(1).state, 1000);
    expect(isUploadAging(attachment, 1000 + uploadRefreshAgeMillis - 1)).toBe(false);
    expect(isUploadAging(attachment, 1000 + uploadRefreshAgeMillis)).toBe(true);
    // A failed one goes on only at Try again; one with nothing on the server has no age.
    expect(isUploadAging({ ...attachment, status: "failed" }, Infinity)).toBe(false);
    expect(isUploadAging({ ...attachment, fileId: null, startedAt: null }, Infinity)).toBe(false);
  });

  it("goes again from nothing, its preview and size kept for the new upload", () => {
    const again = withUploadAgain(started(added(1).state, 0));
    expect(again).toMatchObject({
      status: "waiting",
      waitingFor: "turn",
      fileId: null,
      startedAt: null,
      piecesStored: 0,
      file: null,
      previewStored: false,
      width: 64,
      height: 48,
    });
    expect(again.preview).toEqual(new Uint8Array([1]));
  });

  it("needs adding again when its file changed: failed, with no Try again", () => {
    const failed = withNeedsAddingAgain(started(added(1).state, 0));
    expect(failed).toMatchObject({ status: "failed", fileId: null, problem: "needs-adding-again" });
    expect(problemSentence(failed)).toBe(needsAddingAgainSentence);
    expect(canRetryAttachment(failed)).toBe(false);
    expect(canRetryAttachment({ ...failed, problem: "upload-failed" })).toBe(true);
  });
});
