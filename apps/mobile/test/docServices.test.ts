import type { DocSessionState } from "@zeke/doc-sync";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { ApiResult } from "../src/lib/apiClient.ts";
import { type DocPlace, openCacheDb } from "../src/lib/cacheDb.ts";
import {
  docEditorConfig,
  docMetaOf,
  docStatusPill,
  renamedTitle,
} from "../src/lib/docScreenModel.ts";
import type {
  Doc,
  DocComment,
  DocCommentList,
  DocDetails,
  DocVersionList,
} from "../src/lib/wire.ts";
import { createDocServices } from "../src/state/docServices.ts";
import type { DocSyncListener } from "../src/state/docSyncController.ts";
import type { WorkspaceBinding } from "../src/state/workspaceController.ts";
import { runId, runShown } from "./docAgentRunSamples.ts";
import { commentOf, firstCommentId, listOf, replyOf } from "./docCommentSamples.ts";
import { fakeDocSockets, helloFrame } from "./docFakes.ts";
import { fakeDocImageFiles, fakeDocMediaApi, imageId, pngBytes } from "./docMediaFakes.ts";
import { acmeWorkspace, fakeAppActivity, fakeClock, nodeSqliteDriver, settle } from "./fakes.ts";

const docId = "2f6c1d5e-8a3b-4c7d-9e0f-1a2b3c4d5e6f";
const binding: WorkspaceBinding = {
  accountId: "ada",
  workspaceId: acmeWorkspace.id,
  token: "session-secret",
};
const place: DocPlace = { accountId: "ada", workspaceId: acmeWorkspace.id, docId };

const plans: Doc = {
  _tag: "Doc",
  kind: "doc",
  spaceId: null,
  id: docId,
  title: "Fernhill launch plan",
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

const listener: DocSyncListener = {
  snapshot: () => undefined,
  update: () => undefined,
  state: () => undefined,
  presence: () => undefined,
  cursor: () => undefined,
};

const noop = () => undefined;

/** A promise the test resolves when it chooses. */
const gate = () => {
  let open: () => void = noop;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
};

const setup = async (options: { readonly slowDocList?: Promise<void> } = {}) => {
  const cache = await openCacheDb(nodeSqliteDriver());
  const slowDocList = options.slowDocList;
  /** Held, a doc's copy is still being written: a close with copies is still writing. */
  let snapshotsHeld: Promise<void> | undefined;
  // The doc's sync reads the doc's details last of the cache: held here, the doc is still opening.
  const served: typeof cache = {
    ...cache,
    loadCachedDocMeta: async (...args) => {
      await slowDocList;
      return cache.loadCachedDocMeta(...args);
    },
    saveDocSnapshot: async (...args) => {
      await snapshotsHeld;
      return cache.saveDocSnapshot(...args);
    },
  };
  const clock = fakeClock();
  const sockets = fakeDocSockets({ autoPong: true });
  const sessionEnded: Array<string> = [];
  // An answer, or one the test gives later: the next request is answered with it.
  let renamed: ApiResult<Doc> | Promise<ApiResult<Doc>> = {
    ok: true,
    value: { ...plans, title: "Fernhill plan v2" },
  };
  let detailsAnswer: ApiResult<DocDetails> | Promise<ApiResult<DocDetails>> = {
    ok: false,
    error: { kind: "unauthorized" },
  };
  /** What each share call sent, with its token: the screen never holds the token. */
  const shareCalls: Array<unknown> = [];
  let shareAnswer: ApiResult<DocDetails> | Promise<ApiResult<DocDetails>> = {
    ok: false,
    error: { kind: "offline", reason: "network" },
  };
  let slackAnswer: Promise<ReadonlyArray<{ id: string; name: string }>> = Promise.resolve([]);
  /** What each comment call sent, with its token. */
  const commentCalls: Array<unknown> = [];
  let commentsAnswer: ApiResult<DocCommentList> | Promise<ApiResult<DocCommentList>> = {
    ok: true,
    value: listOf(commentOf(firstCommentId)),
  };
  let commentAnswer: ApiResult<DocComment> = { ok: true, value: commentOf(firstCommentId) };
  /** What each call about agents' changes sent, with its token. */
  const agentRunCalls: Array<unknown> = [];
  /** What each version call sent, with its token. */
  const versionCalls: Array<unknown> = [];
  let versionListAnswer: Promise<ApiResult<DocVersionList>> = Promise.resolve({
    ok: true,
    value: { _tag: "DocVersionList", versions: [] },
  });
  const media = fakeDocMediaApi();
  const imageFiles = fakeDocImageFiles();
  const docs = createDocServices({
    serverOrigin: "https://work.zeke.so",
    docImageFiles: imageFiles.files,
    api: {
      ...media.api,
      searchWorkspace: () => Promise.reject(new Error("Not asked for here.")),
      whiteboardCards: () => Promise.reject(new Error("Not asked for here.")),
      whiteboardCardState: () => Promise.reject(new Error("Not asked for here.")),
      checkDocLive: () =>
        Promise.resolve({
          ok: true,
          value: { _tag: "DocLiveChecked", role: "edit", formatVersion: 1 },
        }),
      createDoc: () => Promise.resolve({ ok: true, value: plans }),
      deleteDoc: () => Promise.resolve({ ok: true, value: { _tag: "DocDeleted", id: docId } }),
      renameDoc: () => Promise.resolve(renamed),
      getDocDetails: () => Promise.resolve(detailsAnswer),
      shareDoc: (token, workspaceId, sharedDocId, target, role) => {
        shareCalls.push(["share", token, workspaceId, sharedDocId, target, role]);
        return Promise.resolve(shareAnswer);
      },
      unshareDoc: (token, workspaceId, sharedDocId, target) => {
        shareCalls.push(["unshare", token, workspaceId, sharedDocId, target]);
        return Promise.resolve(shareAnswer);
      },
      setDocPublicLink: (token, workspaceId, sharedDocId, enabled) => {
        shareCalls.push(["publicLink", token, workspaceId, sharedDocId, enabled]);
        return Promise.resolve(shareAnswer);
      },
      searchDocShareSlackPeople: (token, workspaceId, query) => {
        shareCalls.push(["slack", token, workspaceId, query]);
        return slackAnswer;
      },
      listDocComments: (token, workspaceId, listedDocId) => {
        commentCalls.push(["list", token, workspaceId, listedDocId]);
        return Promise.resolve(commentsAnswer);
      },
      createDocComment: (token, workspaceId, commentedDocId, comment) => {
        commentCalls.push(["create", token, workspaceId, commentedDocId, comment]);
        return Promise.resolve(commentAnswer);
      },
      replyToDocComment: (token, workspaceId, repliedDocId, commentId, reply) => {
        commentCalls.push(["reply", token, workspaceId, repliedDocId, commentId, reply]);
        return Promise.resolve({ ok: true, value: replyOf() });
      },
      setDocCommentResolved: (token, workspaceId, resolvedDocId, commentId, resolved) => {
        commentCalls.push(["resolve", token, workspaceId, resolvedDocId, commentId, resolved]);
        return Promise.resolve(commentAnswer);
      },
      listDocAgentRuns: (token, workspaceId, listedDocId) => {
        agentRunCalls.push(["list", token, workspaceId, listedDocId]);
        return Promise.resolve({ ok: true, value: { runs: [runShown()] } });
      },
      getDocAgentRun: (token, workspaceId, readDocId, id) => {
        agentRunCalls.push(["read", token, workspaceId, readDocId, id]);
        return Promise.resolve({
          ok: false,
          error: { kind: "refused", tag: "DocAgentRunNotFound", status: 404 },
        });
      },
      undoDocAgentRun: (token, workspaceId, undoneDocId, id) => {
        agentRunCalls.push(["undo", token, workspaceId, undoneDocId, id]);
        return Promise.resolve({
          ok: false,
          error: { kind: "refused", tag: "DocAgentChangeTooLarge", status: 409 },
        });
      },
      listDocVersions: (token, workspaceId, listedDocId) => {
        versionCalls.push(["list", token, workspaceId, listedDocId]);
        return versionListAnswer;
      },
      getDocVersion: (token, workspaceId, readDocId, versionId) => {
        versionCalls.push(["read", token, workspaceId, readDocId, versionId]);
        return Promise.resolve({
          ok: false,
          error: { kind: "refused", tag: "DocVersionNotFound", status: 404 },
        });
      },
      copyDocVersion: (token, workspaceId, copiedDocId, versionId) => {
        versionCalls.push(["copy", token, workspaceId, copiedDocId, versionId]);
        return Promise.resolve({ ok: true, value: { ...plans, id: "copied-doc" } });
      },
    },
    cache: () => served,
    openSocket: sockets.openSocket,
    appActivity: fakeAppActivity().activity,
    setTimer: clock.setTimer,
    random: () => 0.5,
    now: clock.now,
    newId: () => "session-1",
    onSessionEnded: (accountId) => sessionEnded.push(accountId),
  });
  return {
    cache,
    clock,
    sockets,
    docs,
    media,
    imageFiles,
    sessionEnded,
    refuseRename: (result: ApiResult<Doc> | Promise<ApiResult<Doc>>) => {
      renamed = result;
    },
    answerDetails: (result: ApiResult<DocDetails> | Promise<ApiResult<DocDetails>>) => {
      detailsAnswer = result;
    },
    shareCalls,
    answerShare: (result: ApiResult<DocDetails> | Promise<ApiResult<DocDetails>>) => {
      shareAnswer = result;
    },
    answerSlack: (people: Promise<ReadonlyArray<{ id: string; name: string }>>) => {
      slackAnswer = people;
    },
    holdSnapshots: (until: Promise<void>) => {
      snapshotsHeld = until;
    },
    commentCalls,
    answerComments: (result: ApiResult<DocCommentList> | Promise<ApiResult<DocCommentList>>) => {
      commentsAnswer = result;
    },
    answerComment: (result: ApiResult<DocComment>) => {
      commentAnswer = result;
    },
    agentRunCalls,
    versionCalls,
    answerVersions: (result: Promise<ApiResult<DocVersionList>>) => {
      versionListAnswer = result;
    },
  };
};

/** A server answer the test gives when it chooses. */
const answerLater = <A>() => {
  let give: (result: ApiResult<A>) => void = noop;
  const answer = new Promise<ApiResult<A>>((resolve) => {
    give = resolve;
  });
  return { answer, give };
};

const detailsOf = (title: string): DocDetails => ({
  ...plans,
  _tag: "DocDetails",
  kind: "doc",
  spaceId: null,
  title,
  ownerImage: null,
  entries: [],
  publicLink: null,
});

/** Opens the doc and types one edit into it, as its editor would. */
const openAndEdit = async (context: Awaited<ReturnType<typeof setup>>) => {
  const opened = await context.docs.openDoc({ docId, listener });
  if (opened === null) throw new Error("The doc did not open.");
  await settle();
  const socket = context.sockets.last();
  socket.open();
  socket.receive(helloFrame("edit"));
  await settle();
  const ydoc = new Y.Doc();
  let edit: Uint8Array = new Uint8Array();
  ydoc.on("update", (update: Uint8Array) => {
    edit = update;
  });
  ydoc.getText("t").insert(0, "Kestrel");
  opened.applyLocalUpdate(edit);
  await settle();
  return opened;
};

describe("doc services", () => {
  it("opens nothing until a workspace is bound, then gives the room only the binding's token", async () => {
    const context = await setup();
    expect(await context.docs.openDoc({ docId, listener })).toBeNull();
    context.docs.bind(binding);
    const opened = await context.docs.openDoc({ docId, listener });
    await settle();
    expect(opened?.state()).toMatchObject({ workspaceId: acmeWorkspace.id });
    expect(context.sockets.last().token).toBe("session-secret");
  });

  it("closes open docs, writing their copies, when the workspace changes", async () => {
    const context = await setup();
    context.docs.bind(binding);
    await openAndEdit(context);
    context.docs.bind({ ...binding, workspaceId: "another-workspace" });
    await context.docs.closeAll(true);
    const cached = await context.cache.loadCachedDoc(place);
    expect(cached.unsent).toHaveLength(1);
    expect(cached.snapshot).toBeDefined();
    expect(context.sockets.last().closedWith).toBeDefined();
  });

  it("closes a deleted doc writing nothing, and forgets its copy and unsent edits", async () => {
    const context = await setup();
    context.docs.bind(binding);
    const opened = await openAndEdit(context);
    expect((await context.cache.loadCachedDoc(place)).unsent).toHaveLength(1);
    await context.docs.closeAndForget(docId);
    expect(opened.state().status).toBe("closed");
    const after = await context.cache.loadCachedDoc(place);
    expect(after).toEqual({ snapshot: undefined, unsent: [] });
    // Closed once: the next closeAll has nothing left to close.
    await context.docs.closeAll(true);
    expect(await context.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
  });

  it("forgets a deleted doc's copy on the phone even when no screen has it open", async () => {
    const context = await setup();
    context.docs.bind(binding);
    await context.cache.appendUnsentDocUpdate(place, new Uint8Array([1]), 1);
    await context.docs.closeAndForget(docId);
    expect((await context.cache.loadCachedDoc(place)).unsent).toEqual([]);
  });

  it("forgets a doc deleted while it was still opening, leaving nothing on the phone", async () => {
    const slow = gate();
    const context = await setup({ slowDocList: slow.opened });
    await context.cache.saveDocSnapshot(place, Y.encodeStateAsUpdate(new Y.Doc()), 1);
    await context.cache.appendUnsentDocUpdate(place, new Uint8Array([1]), 1);
    context.docs.bind(binding);
    const opening = context.docs.openDoc({ docId, listener });
    await settle();

    const forgetting = context.docs.closeAndForget(docId);
    await settle();
    slow.open();
    await forgetting;
    expect(await opening).toBeNull();
    // Nothing is left open to write its copy back later.
    await context.docs.closeAll(true);
    expect(await context.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
  });

  it("forgets a deleted doc only after a close still writing its copies is done", async () => {
    const context = await setup();
    context.docs.bind(binding);
    const opened = await openAndEdit(context);
    const writing = gate();
    context.holdSnapshots(writing.opened);
    const closing = opened.close({ keepCopies: true });
    await settle();

    const forgetting = context.docs.closeAndForget(docId);
    await settle();
    writing.open();
    await Promise.all([closing, forgetting]);
    expect(await context.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
  });

  it("closes open docs without writing when the cache is about to be cleared", async () => {
    const context = await setup();
    context.docs.bind(binding);
    const opened = await openAndEdit(context);
    const before = await context.cache.loadCachedDoc(place);
    await context.docs.closeAll(false);
    expect(opened.state().status).toBe("closed");
    const after = await context.cache.loadCachedDoc(place);
    expect(after.snapshot).toEqual(before.snapshot);
  });

  it("closes a doc still opening when signing out, so nothing is written after the cache is cleared", async () => {
    const slow = gate();
    const context = await setup({ slowDocList: slow.opened });
    await context.cache.saveDocSnapshot(place, Y.encodeStateAsUpdate(new Y.Doc()), 1);
    context.docs.bind(binding);
    const opening = context.docs.openDoc({ docId, listener });
    await settle();

    // Signing out: the docs close first, then the token goes, then the cache is cleared.
    let closed = false;
    const closingAll = context.docs.closeAll(false).then(() => {
      closed = true;
    });
    context.docs.bind(null);
    await settle();
    expect(closed).toBe(false);

    slow.open();
    await closingAll;
    await context.cache.clearAccountData("ada");
    expect(await opening).toBeNull();
    await context.clock.advance(60_000);
    await settle();
    expect(await context.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
    for (const socket of context.sockets.sockets) {
      expect(socket.closedWith).toBeDefined();
    }
  });

  it("closes only the left workspace's docs, those still opening included", async () => {
    const elsewhere = gate();
    const kept = await setup({ slowDocList: elsewhere.opened });
    kept.docs.bind(binding);
    const stillOpening = kept.docs.openDoc({ docId, listener });
    await settle();
    // Another workspace's docs close at once, without waiting for this one.
    await kept.docs.closeAll(false, "another-workspace");
    elsewhere.open();
    const opened = await stillOpening;
    expect(opened?.state().status).not.toBe("closed");
    await kept.docs.closeAll(false, acmeWorkspace.id);
    expect(opened?.state().status).toBe("closed");

    const slow = gate();
    const left = await setup({ slowDocList: slow.opened });
    left.docs.bind(binding);
    const opening = left.docs.openDoc({ docId, listener });
    await settle();
    const leaving = left.docs.closeAll(false, acmeWorkspace.id);
    slow.open();
    await leaving;
    // Still bound to the workspace: dropped all the same, as its cache is cleared next.
    expect(await opening).toBeNull();
  });

  it("renames through the server and says why not in a calm sentence", async () => {
    const context = await setup();
    expect(await context.docs.renameDoc(docId, "Plan")).toEqual({
      ok: false,
      problem: "You're no longer in this workspace.",
    });
    context.docs.bind(binding);
    const done = await context.docs.renameDoc(docId, "Fernhill plan v2");
    expect(done.ok && done.value.title).toBe("Fernhill plan v2");
    context.refuseRename({
      ok: false,
      error: { kind: "refused", tag: "DocNotFound", status: 404 },
    });
    expect(await context.docs.renameDoc(docId, "Plan")).toEqual({
      ok: false,
      problem: "This doc isn't available any more.",
    });
  });

  it("reopens a doc offline with the title and role it had online, before any docs list was saved", async () => {
    const context = await setup();
    context.docs.bind(binding);
    // Opened online: the room says the role, and the details give the title.
    context.answerDetails({
      ok: true,
      value: {
        ...plans,
        _tag: "DocDetails",
        kind: "doc",
        spaceId: null,
        title: "Kestrel plan",
        isOwner: false,
        ownerImage: null,
        entries: [],
        publicLink: null,
      },
    });
    const online = await openAndEdit(context);
    expect((await context.docs.docDetails(docId)).ok).toBe(true);
    await online.close();
    expect(await context.cache.loadDocList("ada", acmeWorkspace.id)).toBeUndefined();

    // Reopened offline: the details fail and the room never answers.
    context.answerDetails({ ok: false, error: { kind: "offline", reason: "network" } });
    expect((await context.docs.docDetails(docId)).ok).toBe(false);
    const offline = await context.docs.openDoc({ docId, listener });
    await settle();
    expect(offline?.state()).toMatchObject({ role: "edit", canEdit: true });
    expect((await context.docs.listedDoc(docId))?.title).toBe("Kestrel plan");
  });

  it("keeps a rename for the doc's next offline open, and other listed docs as they were", async () => {
    const context = await setup();
    const other = { ...plans, id: "other-doc", title: "Other" };
    await context.cache.saveDocList(
      "ada",
      acmeWorkspace.id,
      { docs: [other, plans], folders: [] },
      1,
    );
    context.docs.bind(binding);
    expect((await context.docs.renameDoc(docId, "Fernhill plan v2")).ok).toBe(true);
    expect((await context.docs.listedDoc(docId))?.title).toBe("Fernhill plan v2");
    expect(
      (await context.cache.loadDocList("ada", acmeWorkspace.id))?.docs.map(({ title }) => title),
    ).toEqual(["Other", "Fernhill plan v2"]);
  });

  it("never lets an older details answer write over a newer rename on the phone", async () => {
    const context = await setup();
    context.docs.bind(binding);
    const late = answerLater<DocDetails>();
    context.answerDetails(late.answer);
    const asked = context.docs.docDetails(docId);
    expect((await context.docs.renameDoc(docId, "Fernhill plan v2")).ok).toBe(true);
    late.give({ ok: true, value: detailsOf("Fernhill launch plan") });
    expect((await asked).ok).toBe(true);
    expect((await context.cache.loadCachedDocMeta(place))?.title).toBe("Fernhill plan v2");
  });

  it("never lets an older details answer write over a newer one on the phone", async () => {
    const context = await setup();
    context.docs.bind(binding);
    const late = answerLater<DocDetails>();
    context.answerDetails(late.answer);
    const older = context.docs.docDetails(docId);
    context.answerDetails({ ok: true, value: detailsOf("Kestrel plan") });
    expect((await context.docs.docDetails(docId)).ok).toBe(true);
    late.give({ ok: true, value: detailsOf("Fernhill launch plan") });
    expect((await older).ok).toBe(true);
    expect((await context.cache.loadCachedDocMeta(place))?.title).toBe("Kestrel plan");
  });

  it("keeps a newer rename that answers after an older details answer was kept", async () => {
    const context = await setup();
    context.docs.bind(binding);
    const details = answerLater<DocDetails>();
    context.answerDetails(details.answer);
    const asked = context.docs.docDetails(docId);
    const renamed = answerLater<Doc>();
    context.refuseRename(renamed.answer);
    const renaming = context.docs.renameDoc(docId, "Fernhill plan v2");
    details.give({ ok: true, value: detailsOf("Fernhill launch plan") });
    expect((await asked).ok).toBe(true);
    expect((await context.cache.loadCachedDocMeta(place))?.title).toBe("Fernhill launch plan");
    renamed.give({ ok: true, value: { ...plans, title: "Fernhill plan v2" } });
    expect((await renaming).ok).toBe(true);
    expect((await context.cache.loadCachedDocMeta(place))?.title).toBe("Fernhill plan v2");
  });

  it("keeps nothing a signed-out account's answer brings back", async () => {
    const context = await setup();
    context.docs.bind(binding);
    context.answerDetails({
      ok: true,
      value: {
        ...plans,
        _tag: "DocDetails",
        kind: "doc",
        spaceId: null,
        ownerImage: null,
        entries: [],
        publicLink: null,
      },
    });
    const asked = context.docs.docDetails(docId);
    context.docs.bind(null);
    expect((await asked).ok).toBe(true);
    expect(await context.cache.loadCachedDocMeta(place)).toBeUndefined();
  });

  it("tells its listeners of DocsChanged while bound, until each stops", async () => {
    const context = await setup();
    let changes = 0;
    const stop = context.docs.onDocsChanged(() => {
      changes += 1;
    });
    context.docs.heard({ _tag: "DocsChanged" });
    expect(changes).toBe(0);
    context.docs.bind(binding);
    context.docs.heard({ _tag: "ChannelsChanged" });
    context.docs.heard({ _tag: "DocsChanged" });
    expect(changes).toBe(1);
    stop();
    context.docs.heard({ _tag: "DocsChanged" });
    expect(changes).toBe(1);
  });

  it("tells its comment listeners which doc's comments changed, only while bound", async () => {
    const context = await setup();
    const heard: Array<string> = [];
    const stop = context.docs.onDocCommentsChanged((changed) => heard.push(changed));
    context.docs.heard({ _tag: "DocCommentsChanged", docId });
    expect(heard).toEqual([]);
    context.docs.bind(binding);
    context.docs.heard({ _tag: "DocCommentsChanged", docId });
    context.docs.heard({ _tag: "DocsChanged" });
    expect(heard).toEqual([docId]);
    stop();
    context.docs.heard({ _tag: "DocCommentsChanged", docId });
    expect(heard).toEqual([docId]);
  });

  it("tells its screens when agents changed a doc, and any doc once back online", async () => {
    const context = await setup();
    const heard: Array<string | null> = [];
    const stop = context.docs.onDocAgentRunsChanged((changed) => heard.push(changed));
    context.docs.heard({ _tag: "DocAgentRunsChanged", docId });
    context.docs.liveStatus("connected");
    expect(heard).toEqual([]);
    context.docs.liveStatus("reconnecting");
    context.docs.bind(binding);
    context.docs.heard({ _tag: "DocAgentRunsChanged", docId });
    context.docs.liveStatus("connected");
    context.docs.liveStatus("connected");
    expect(heard).toEqual([docId, null]);
    stop();
    context.docs.heard({ _tag: "DocAgentRunsChanged", docId });
    expect(heard).toEqual([docId, null]);
  });

  it("reads and undoes agents' changes with the binding's token, and says calmly why not", async () => {
    const context = await setup();
    expect(await context.docs.listDocAgentRuns(docId)).toMatchObject({ ok: false });
    expect(context.agentRunCalls).toEqual([]);
    context.docs.bind(binding);
    const listed = await context.docs.listDocAgentRuns(docId);
    expect(listed.ok && listed.value.runs.map(({ id }) => id)).toEqual([runId]);
    const problems = [
      await context.docs.getDocAgentRun(docId, runId),
      await context.docs.undoDocAgentRun(docId, runId),
    ].map((result) => (result.ok ? "" : result.problem));
    expect(problems.every((problem) => problem.length > 0 && !problem.includes("DocAgent"))).toBe(
      true,
    );
    expect(new Set(problems).size).toBe(2);
    expect(context.agentRunCalls).toEqual([
      ["list", "session-secret", acmeWorkspace.id, docId],
      ["read", "session-secret", acmeWorkspace.id, docId, runId],
      ["undo", "session-secret", acmeWorkspace.id, docId, runId],
    ]);
  });

  it("keeps on the phone which lines the person closed, until they leave the workspace", async () => {
    const context = await setup();
    const closed = { [runId]: "2026-12-12T09:23:00.000Z" };
    context.docs.keepClosedDocAgentRuns(docId, closed);
    context.docs.bind(binding);
    expect(await context.docs.closedDocAgentRuns(docId)).toEqual({});
    context.docs.keepClosedDocAgentRuns(docId, closed);
    context.docs.keepClosedDocAgentRuns("another-doc", {});
    await settle();
    expect(await context.docs.closedDocAgentRuns(docId)).toEqual(closed);
    expect(await context.docs.closedDocAgentRuns("another-doc")).toEqual({});
    context.docs.bind({ ...binding, workspaceId: "another-workspace" });
    expect(await context.docs.closedDocAgentRuns(docId)).toEqual({});
  });

  it("reads and writes comments with the binding's token, keeping none of them", async () => {
    const context = await setup();
    expect(await context.docs.listDocComments(docId)).toEqual({
      ok: false,
      problem: "You're no longer in this workspace.",
      moved: true,
    });
    expect(context.commentCalls).toEqual([]);
    context.docs.bind(binding);
    const listed = await context.docs.listDocComments(docId);
    expect(listed.ok && listed.value.comments.map((comment) => comment.id)).toEqual([
      firstCommentId,
    ]);
    const comment = {
      body: "Is Friday still right?",
      quote: "Kestrel",
      anchor: { start: "AQID", end: "BAUG" },
      mentionedUserIds: ["brams"],
    };
    expect((await context.docs.createDocComment(docId, comment)).ok).toBe(true);
    const reply = { body: "Yes.", mentionedUserIds: [] };
    expect((await context.docs.replyToDocComment(docId, firstCommentId, reply)).ok).toBe(true);
    expect((await context.docs.setDocCommentResolved(docId, firstCommentId, true)).ok).toBe(true);
    expect(context.commentCalls).toEqual([
      ["list", "session-secret", acmeWorkspace.id, docId],
      ["create", "session-secret", acmeWorkspace.id, docId, comment],
      ["reply", "session-secret", acmeWorkspace.id, docId, firstCommentId, reply],
      ["resolve", "session-secret", acmeWorkspace.id, docId, firstCommentId, true],
    ]);
  });

  it("comments on a whole image by its block, never with an anchor", async () => {
    const context = await setup();
    context.docs.bind(binding);
    const created = await context.docs.createDocComment(docId, {
      body: "Is this the right van?",
      quote: "Bay 4",
      anchor: { start: "AQID", end: "BAUG" },
      targetBlockId: "img-1",
      mentionedUserIds: [],
    });
    expect(created.ok).toBe(true);
    expect(context.commentCalls.at(-1)).toEqual([
      "create",
      "session-secret",
      acmeWorkspace.id,
      docId,
      {
        body: "Is this the right van?",
        quote: "Bay 4",
        anchor: null,
        targetBlockId: "img-1",
        mentionedUserIds: [],
      },
    ]);
  });

  it("reads images with the bound token, and forgets them and their files on a move or sign-out", async () => {
    const context = await setup();
    expect(await context.docs.media.imageDataUrl(docId, imageId)).toBeNull();
    expect(context.media.calls).toEqual([]);
    context.docs.bind(binding);
    const dataUrl = await context.docs.media.imageDataUrl(docId, imageId);
    expect(dataUrl?.startsWith("data:image/png;base64,")).toBe(true);
    expect(await context.docs.media.imageFile(docId, imageId)).toBe(
      `file:///cache/zeke-doc-images/${docId}-${imageId}.png`,
    );
    expect(context.media.calls[0]?.slice(0, 5)).toEqual([
      "image",
      "session-secret",
      acmeWorkspace.id,
      docId,
      imageId,
    ]);
    context.docs.bind({ ...binding, workspaceId: "globex" });
    expect(context.imageFiles.wipes()).toBe(1);
    expect(context.docs.media.cachedImage(docId, imageId)).toBeNull();
    context.docs.bind(null);
    expect(context.imageFiles.wipes()).toBe(2);
    // A new upload's bytes are kept for the page at once, without reading them back.
    context.docs.bind(binding);
    const uploaded = await context.docs.media.uploadImage(docId, pngBytes());
    expect(uploaded).toEqual({ ok: true, value: { id: imageId, width: 64, height: 48 } });
    expect(context.docs.media.cachedImage(docId, imageId)).toBe(dataUrl);
  });

  it("asks for versions with the bound token, and says why one is gone", async () => {
    const context = await setup();
    context.docs.bind(binding);
    expect((await context.docs.listDocVersions(docId)).ok).toBe(true);
    expect(await context.docs.getDocVersion(docId, "v1")).toEqual({
      ok: false,
      problem: "That version isn't there any more.",
    });
    const copied = await context.docs.copyDocVersion(docId, "v1");
    expect(copied.ok && copied.value.id).toBe("copied-doc");
    expect(context.versionCalls).toEqual([
      ["list", "session-secret", acmeWorkspace.id, docId],
      ["read", "session-secret", acmeWorkspace.id, docId, "v1"],
      ["copy", "session-secret", acmeWorkspace.id, docId, "v1"],
    ]);
  });

  it("drops a versions answer that comes after the person moved", async () => {
    const context = await setup();
    context.docs.bind(binding);
    const later = answerLater<DocVersionList>();
    context.answerVersions(later.answer);
    const asked = context.docs.listDocVersions(docId);
    context.docs.bind({ ...binding, workspaceId: "1c7a9b0e-4d2e-4e6f-8a9b-2d3e4f5a6b7c" });
    later.give({ ok: true, value: { _tag: "DocVersionList", versions: [] } });
    expect(await asked).toEqual({
      ok: false,
      problem: "You're no longer in this workspace.",
      moved: true,
    });
  });

  it("drops a comment answer that comes after the person moved, and says why a call failed", async () => {
    const context = await setup();
    context.docs.bind(binding);
    const later = answerLater<DocCommentList>();
    context.answerComments(later.answer);
    const asked = context.docs.listDocComments(docId);
    context.docs.bind({ ...binding, workspaceId: "1c7a9b0e-4d2e-4e6f-8a9b-2d3e4f5a6b7c" });
    later.give({ ok: true, value: listOf(commentOf(firstCommentId)) });
    expect(await asked).toEqual({
      ok: false,
      problem: "You're no longer in this workspace.",
      moved: true,
    });

    context.docs.bind(binding);
    context.answerComment({
      ok: false,
      error: { kind: "refused", tag: "DocCommentNotFound", status: 404 },
    });
    expect(await context.docs.setDocCommentResolved(docId, firstCommentId, true)).toEqual({
      ok: false,
      problem: "That comment isn't there any more.",
    });
    context.answerComment({
      ok: false,
      error: { kind: "refused", tag: "DocActionNotAllowed", status: 403 },
    });
    expect(await context.docs.setDocCommentResolved(docId, firstCommentId, true)).toEqual({
      ok: false,
      problem: "You can't comment on this doc any more.",
      notAllowed: true,
    });
    context.answerComment({ ok: false, error: { kind: "unauthorized" } });
    expect((await context.docs.setDocCommentResolved(docId, firstCommentId, false)).ok).toBe(false);
    expect(context.sessionEnded).toContain("ada");
  });

  it("shares, changes and removes access with the binding's token, keeping the answer for offline", async () => {
    const context = await setup();
    expect(await context.docs.shareDoc(docId, { kind: "user", userId: "brams" }, "edit")).toEqual({
      ok: false,
      problem: "You're no longer in this workspace.",
    });
    context.docs.bind(binding);
    const shared = {
      ...detailsOf("Fernhill launch plan"),
      isShared: true,
      entries: [
        {
          kind: "user" as const,
          userId: "brams",
          name: "Bram",
          image: null,
          role: "edit" as const,
        },
      ],
    };
    context.answerShare({ ok: true, value: shared });
    expect(await context.docs.shareDoc(docId, { kind: "user", userId: "brams" }, "edit")).toEqual({
      ok: true,
      value: shared,
    });
    expect((await context.cache.loadCachedDocMeta(place))?.isShared).toBe(true);
    await context.docs.unshareDoc(docId, { kind: "channel", channelId: "launch" });
    await context.docs.setDocPublicLink(docId, true);
    expect(context.shareCalls).toEqual([
      [
        "share",
        "session-secret",
        acmeWorkspace.id,
        docId,
        { kind: "user", userId: "brams" },
        "edit",
      ],
      [
        "unshare",
        "session-secret",
        acmeWorkspace.id,
        docId,
        { kind: "channel", channelId: "launch" },
      ],
      ["publicLink", "session-secret", acmeWorkspace.id, docId, true],
    ]);
  });

  it("says a doc that is gone lost its access, and other refusals only calmly", async () => {
    const context = await setup();
    context.docs.bind(binding);
    context.answerShare({
      ok: false,
      error: { kind: "refused", tag: "DocNotFound", status: 404 },
    });
    expect(await context.docs.setDocPublicLink(docId, true)).toEqual({
      ok: false,
      problem: "This doc isn't available any more.",
      accessLost: true,
    });
    context.answerShare({
      ok: false,
      error: { kind: "refused", tag: "PublicDocLinksDisabled", status: 403 },
    });
    expect(await context.docs.setDocPublicLink(docId, true)).toEqual({
      ok: false,
      problem: "Public links are turned off for this workspace.",
    });
    // A target the server will not take reads as that, never as something mistyped.
    context.answerShare({
      ok: false,
      error: { kind: "refused", tag: "InvalidWorkspaceRequest", status: 400 },
    });
    expect(await context.docs.shareDoc(docId, { kind: "user", userId: "brams" }, "edit")).toEqual({
      ok: false,
      problem: "This doc cannot be shared with that person or channel.",
    });
  });

  it("finds people only on Slack in the bound workspace, and none after a move", async () => {
    const context = await setup();
    expect(await context.docs.searchDocShareSlackPeople("de")).toEqual([]);
    context.docs.bind(binding);
    context.answerSlack(Promise.resolve([{ id: "U1", name: "Dele Okafor" }]));
    expect(await context.docs.searchDocShareSlackPeople("de")).toEqual([
      { id: "U1", name: "Dele Okafor" },
    ]);
    let answer: (people: ReadonlyArray<{ id: string; name: string }>) => void = noop;
    context.answerSlack(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const late = context.docs.searchDocShareSlackPeople("del");
    context.docs.bind({ ...binding, workspaceId: "another-workspace" });
    answer([{ id: "U1", name: "Dele Okafor" }]);
    expect(await late).toEqual([]);
    expect(context.shareCalls).toEqual([
      ["slack", "session-secret", acmeWorkspace.id, "de"],
      ["slack", "session-secret", acmeWorkspace.id, "del"],
    ]);
  });

  it("tells share sheets when the account or workspace changes, or the person signs out", async () => {
    const context = await setup();
    let moves = 0;
    const stop = context.docs.onPlaceChanged(() => {
      moves += 1;
    });
    context.docs.bind(binding);
    context.docs.bind(binding);
    expect(moves).toBe(0);
    context.docs.bind({ ...binding, workspaceId: "another-workspace" });
    context.docs.bind(null);
    expect(moves).toBe(2);
    stop();
    context.docs.bind(binding);
    context.docs.bind(null);
    expect(moves).toBe(2);
  });

  it("asks the account to check itself when the server refuses the token", async () => {
    const context = await setup();
    context.docs.bind(binding);
    const result = await context.docs.docDetails(docId);
    expect(result.ok).toBe(false);
    expect(context.sessionEnded).toEqual(["ada"]);
  });
});

const liveState = (changes: Partial<DocSessionState> = {}): DocSessionState => ({
  sessionId: "session-1",
  accountId: "ada",
  workspaceId: acmeWorkspace.id,
  docId,
  status: "live",
  role: "edit",
  canEdit: true,
  unsupportedFormat: false,
  synced: true,
  unsentCount: 0,
  unsentConflict: null,
  hasUnsentRescue: false,
  problem: null,
  sizeLimit: "under",
  ...changes,
});

describe("the doc screen's model", () => {
  it("edits only for an editor while the doc takes edits", () => {
    const config = docEditorConfig({ state: liveState(), doc: plans, meta: "", theme: "light" });
    expect(config).toMatchObject({ mode: "edit", showComments: true });
    expect(
      docEditorConfig({
        state: liveState({ canEdit: false }),
        doc: plans,
        meta: "",
        theme: "dark",
      }),
    ).toMatchObject({ mode: "comment", showComments: true, theme: "dark" });
    expect(
      docEditorConfig({
        state: liveState({ role: "comment" }),
        doc: plans,
        meta: "",
        theme: "light",
      }),
    ).toMatchObject({ mode: "comment", showComments: true });
  });

  it("keeps a viewer read-only with no comments, and reads as a viewer before anyone says", () => {
    expect(
      docEditorConfig({
        state: liveState({ role: "view", canEdit: true }),
        doc: plans,
        meta: "",
        theme: "light",
      }),
    ).toMatchObject({ mode: "view", showComments: false });
    expect(
      docEditorConfig({ state: null, doc: undefined, meta: "", theme: "light" }),
    ).toMatchObject({ mode: "view", showComments: false, title: "" });
  });

  it("shows Offline while offline, else what a commenter or viewer may do", () => {
    expect(docStatusPill(liveState({ status: "offline" }), "edit")).toBe("offline");
    expect(docStatusPill(liveState(), "edit")).toBeNull();
    expect(docStatusPill(liveState(), "comment")).toBe("comment");
    expect(docStatusPill(null, "view")).toBe("view");
  });

  it("says where the doc is shared under its title, and when it was edited", () => {
    const editedAt = new Date(2026, 11, 12, 12).getTime();
    const localDoc = { ...plans, editedAt: new Date(editedAt).toISOString() };
    expect(docMetaOf(undefined, editedAt)).toBe("");
    expect(docMetaOf(localDoc, editedAt + 30_000)).toBe("Private · Edited just now");
    expect(docMetaOf(localDoc, editedAt + 2 * 60_000)).toBe("Private · Edited 2m ago");
    expect(docMetaOf(localDoc, editedAt + 3 * 3_600_000)).toBe("Private · Edited 3h ago");
    expect(docMetaOf(localDoc, editedAt + 2 * 86_400_000)).toBe("Private · Edited 2d ago");
    expect(docMetaOf(localDoc, editedAt + 30 * 86_400_000)).toBe("Private · Edited Dec 12");
    expect(docMetaOf({ ...localDoc, editedAt: "not a time" }, editedAt)).toBe("Private · Edited");
    expect(
      docMetaOf(
        {
          ...localDoc,
          isShared: true,
          sharedChannels: [{ channelId: "c1", name: "launch", role: "edit" }],
        },
        editedAt,
      ),
    ).toBe("# launch · Edited just now");
    const details: DocDetails = {
      ...localDoc,
      _tag: "DocDetails",
      kind: "doc",
      spaceId: null,
      isShared: true,
      isOwner: false,
      ownerImage: null,
      entries: [],
      publicLink: null,
    };
    expect(docMetaOf(details, editedAt + 5 * 60_000)).toBe("Shared by Ada · Edited 5m ago");
  });

  it("renames only to a new title the server can store, empty included", () => {
    expect(renamedTitle("  Fernhill plan  ", "Plans")).toBe("Fernhill plan");
    expect(renamedTitle("   ", "Plans")).toBe("");
    expect(renamedTitle("", "")).toBeUndefined();
    expect(renamedTitle("Plans ", "Plans")).toBeUndefined();
    expect(renamedTitle("a".repeat(200), "Plans")).toBe("a".repeat(200));
    expect(renamedTitle("a".repeat(201), "Plans")).toBeUndefined();
  });
});
