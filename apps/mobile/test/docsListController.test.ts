import { describe, expect, it } from "vitest";
import type { RefusalTag } from "@zeke/shared/refusalStatuses";
import type { ApiResult } from "../src/lib/apiClient.ts";
import { type CacheDb, openCacheDb } from "../src/lib/cacheDb.ts";
import { nextNumber } from "../src/lib/newestAnswers.ts";
import type { LiveStatus } from "../src/lib/liveRoom.ts";
import type { Doc, DocDeleted, DocFolder, DocFolderDeleted, DocList } from "../src/lib/wire.ts";
import {
  createDocsListController,
  type DocsListServices,
} from "../src/state/docsListController.ts";
import type { WorkspaceBinding, WorkspaceParticipant } from "../src/state/workspaceController.ts";
import { bramsDocOf, docIdOf, docOf, folderIdOf, folderOf } from "./docsSamples.ts";
import { acmeWorkspace, ada, designWorkspace, nodeSqliteDriver, settle } from "./fakes.ts";

type Api = DocsListServices["api"];

const noop = () => undefined;

/** An answer the test gives when it chooses. */
const deferred = <A>() => {
  let resolve: (value: A) => void = noop;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const ok = <A>(value: A): ApiResult<A> => ({ ok: true, value });
const refused = (tag: RefusalTag): ApiResult<never> => ({
  ok: false,
  error: { kind: "refused", tag, status: 403 },
});
/** A server answer given at once. */
const now =
  <A>(value: A) =>
  () =>
    Promise.resolve(value);

/** What each write of the fake server answers, set by the test. */
interface WriteAnswers {
  createDoc?: () => Promise<ApiResult<Doc>>;
  renameDoc?: () => Promise<ApiResult<Doc>>;
  moveDoc?: () => Promise<ApiResult<Doc>>;
  deleteDoc?: () => Promise<ApiResult<DocDeleted>>;
  createDocFolder?: () => Promise<ApiResult<DocFolder>>;
  renameDocFolder?: () => Promise<ApiResult<DocFolder>>;
  deleteDocFolder?: () => Promise<ApiResult<DocFolderDeleted>>;
}

const answerOf = <A>(answer: (() => Promise<A>) | undefined): Promise<A> =>
  answer === undefined ? Promise.reject(new Error("The test gave no answer.")) : answer();

const listOf = (docs: ReadonlyArray<Doc>, folders: ReadonlyArray<DocFolder> = []): DocList => ({
  _tag: "DocList",
  docs,
  folders,
});

const acme: WorkspaceBinding = { accountId: ada.id, workspaceId: acmeWorkspace.id, token: "t-ada" };
const design: WorkspaceBinding = {
  accountId: ada.id,
  workspaceId: designWorkspace.id,
  token: "t-ada",
};

/**
 * The list with fakes: a server whose list answers wait until the test
 * gives them (`answerList`) unless `autoList` is set, the phone's real
 * cache on SQLite in memory, a workspace that binds by hand, and doc
 * services that record what was forgotten.
 */
const setup = async (
  options: { readonly autoList?: DocList; readonly forgetting?: Promise<void> } = {},
) => {
  /** What the server lists while `autoList` is set; `serve` changes it, as a write would. */
  let served = options.autoList;
  const cache: CacheDb = await openCacheDb(nodeSqliteDriver());
  const pendingLists: Array<{
    readonly binding: WorkspaceBinding;
    readonly answer: (result: ApiResult<DocList>) => void;
  }> = [];
  const calls: Array<string> = [];
  const answers: WriteAnswers = {};
  const api: Api = {
    listDocs: (token, workspaceId) => {
      calls.push(`listDocs ${workspaceId}`);
      if (served !== undefined) {
        return Promise.resolve(ok(served));
      }
      const { promise, resolve } = deferred<ApiResult<DocList>>();
      pendingLists.push({ binding: { accountId: "", workspaceId, token }, answer: resolve });
      return promise;
    },
    createDoc: (_token, workspaceId, request) => {
      calls.push(`createDoc ${workspaceId} ${JSON.stringify(request)}`);
      return answerOf(answers.createDoc);
    },
    renameDoc: (_token, _workspaceId, docId, title) => {
      calls.push(`renameDoc ${docId} ${title}`);
      return answerOf(answers.renameDoc);
    },
    moveDoc: (_token, _workspaceId, docId, folderId) => {
      calls.push(`moveDoc ${docId} ${String(folderId)}`);
      return answerOf(answers.moveDoc);
    },
    deleteDoc: (_token, _workspaceId, docId) => {
      calls.push(`deleteDoc ${docId}`);
      return answerOf(answers.deleteDoc);
    },
    createDocFolder: (_token, _workspaceId, name) => {
      calls.push(`createDocFolder ${name}`);
      return answerOf(answers.createDocFolder);
    },
    renameDocFolder: (_token, _workspaceId, folderId, name) => {
      calls.push(`renameDocFolder ${folderId} ${name}`);
      return answerOf(answers.renameDocFolder);
    },
    deleteDocFolder: (_token, _workspaceId, folderId) => {
      calls.push(`deleteDocFolder ${folderId}`);
      return answerOf(answers.deleteDocFolder);
    },
  };
  let participant: WorkspaceParticipant | null = null;
  let binding: WorkspaceBinding | null = null;
  const docsChanged = new Set<() => void>();
  const forgotten: Array<string> = [];
  const sessionsEnded: Array<string> = [];
  const controller = createDocsListController({
    api,
    cache: () => cache,
    workspace: {
      attach: (next) => {
        participant = next;
        next.bind(binding);
        return () => {
          participant = null;
        };
      },
    },
    docs: {
      onDocsChanged: (listener) => {
        docsChanged.add(listener);
        return () => {
          docsChanged.delete(listener);
        };
      },
      closeAndForget: async (docId) => {
        forgotten.push(docId);
        await options.forgetting;
        await cache.forgetDoc({ accountId: ada.id, workspaceId: acmeWorkspace.id, docId });
      },
    },
    now: () => 1_000_000,
    onSessionEnded: (accountId) => {
      sessionsEnded.push(accountId);
    },
  });
  controller.start();
  return {
    controller,
    cache,
    calls,
    forgotten,
    sessionsEnded,
    answers,
    serve: (docs: ReadonlyArray<Doc>, folders: ReadonlyArray<DocFolder> = []) => {
      served = listOf(docs, folders);
    },
    bind: (next: WorkspaceBinding | null) => {
      binding = next;
      participant?.bind(next);
    },
    liveStatus: (status: LiveStatus) => participant?.liveStatus(status),
    docsChanged: () => {
      for (const listener of docsChanged) {
        listener();
      }
    },
    /** Answers the oldest list read still waiting. */
    answerList: async (result: ApiResult<DocList>) => {
      await settle();
      const next = pendingLists.shift();
      if (next === undefined) {
        throw new Error("No list read is waiting.");
      }
      next.answer(result);
      await settle();
    },
    waitingLists: () => pendingLists.map(({ binding: bound }) => bound.workspaceId),
    ids: () => controller.getSnapshot().docs.map(({ id }) => id),
  };
};

describe("docs list controller", () => {
  it("opens from the phone's copy at once, then shows and saves the server's list", async () => {
    const harness = await setup();
    await harness.cache.saveDocList(
      ada.id,
      acmeWorkspace.id,
      { docs: [docOf(1)], folders: [folderOf(1, "Board prep")] },
      1,
    );
    harness.bind(acme);
    expect(harness.controller.getSnapshot().status).toBe("loading");
    await settle();
    expect(harness.controller.getSnapshot()).toMatchObject({ status: "ready", fromCache: true });
    expect(harness.ids()).toEqual([docIdOf(1)]);
    await harness.answerList(ok(listOf([docOf(2), docOf(1)])));
    expect(harness.controller.getSnapshot()).toMatchObject({ fromCache: false, problem: null });
    expect(harness.ids()).toEqual([docIdOf(2), docIdOf(1)]);
    const saved = await harness.cache.loadDocList(ada.id, acmeWorkspace.id);
    expect(saved?.docs.map(({ id }) => id)).toEqual([docIdOf(2), docIdOf(1)]);
    expect(saved?.folders).toEqual([]);
  });

  it("never lets the phone's copy cover a server answer that came first", async () => {
    const harness = await setup({ autoList: listOf([docOf(2)]) });
    await harness.cache.saveDocList(ada.id, acmeWorkspace.id, { docs: [docOf(1)], folders: [] }, 1);
    harness.bind(acme);
    await settle();
    expect(harness.ids()).toEqual([docIdOf(2)]);
    expect(harness.controller.getSnapshot().fromCache).toBe(false);
  });

  it("knows which docs have unsent edits", async () => {
    const harness = await setup({ autoList: listOf([docOf(1), docOf(2)]) });
    harness.bind(acme);
    await settle();
    expect(harness.controller.getSnapshot().unsentDocIds).toEqual([]);
    await harness.cache.appendUnsentDocUpdate(
      { accountId: ada.id, workspaceId: acmeWorkspace.id, docId: docIdOf(2) },
      new Uint8Array([1, 2]),
      1,
    );
    await harness.controller.refreshUnsent();
    expect(harness.controller.getSnapshot().unsentDocIds).toEqual([docIdOf(2)]);
  });

  it("reads the list again when the room says the docs changed, and after a reconnect", async () => {
    const harness = await setup();
    harness.bind(acme);
    await harness.answerList(ok(listOf([docOf(1)])));
    harness.docsChanged();
    await harness.answerList(ok(listOf([docOf(1), bramsDocOf(2)])));
    expect(harness.ids()).toEqual([docIdOf(1), docIdOf(2)]);
    harness.liveStatus("connected");
    expect(harness.waitingLists()).toEqual([acmeWorkspace.id]);
    await harness.answerList(ok(listOf([docOf(1)])));
    expect(harness.ids()).toEqual([docIdOf(1)]);
  });

  it("drops a list of the workspace the person left, and starts the next one empty", async () => {
    const harness = await setup();
    harness.bind(acme);
    harness.bind(design);
    expect(harness.controller.getSnapshot()).toMatchObject({ status: "loading", docs: [] });
    // Acme's answer arrives after the move: it is not shown, nor saved.
    await harness.answerList(ok(listOf([docOf(1)])));
    expect(harness.ids()).toEqual([]);
    expect(await harness.cache.loadDocList(ada.id, acmeWorkspace.id)).toBeUndefined();
    await harness.answerList(ok(listOf([docOf(2)])));
    expect(harness.ids()).toEqual([docIdOf(2)]);
    harness.bind(null);
    expect(harness.controller.getSnapshot()).toMatchObject({ status: "idle", docs: [] });
  });

  it("says calmly why the list may be out of date, keeps what it had, and checks the session", async () => {
    const harness = await setup();
    harness.bind(acme);
    await harness.answerList(ok(listOf([docOf(1)])));
    harness.docsChanged();
    await harness.answerList({ ok: false, error: { kind: "offline", reason: "network" } });
    expect(harness.controller.getSnapshot().problem).not.toBeNull();
    expect(harness.ids()).toEqual([docIdOf(1)]);
    harness.docsChanged();
    await harness.answerList({ ok: false, error: { kind: "unauthorized" } });
    expect(harness.sessionsEnded).toEqual([ada.id]);
  });

  it("creates a doc, shows it first at once, and answers it so the screen opens it", async () => {
    const harness = await setup({ autoList: listOf([docOf(1)]) });
    harness.bind(acme);
    await settle();
    const created = docOf(5, { title: "", folderId: folderIdOf(1) });
    harness.serve([created, docOf(1)]);
    const answer = deferred<ApiResult<Doc>>();
    harness.answers.createDoc = () => answer.promise;
    const pending = harness.controller.createDoc({ folderId: folderIdOf(1) });
    expect(harness.controller.getSnapshot().creating).toBe(true);
    answer.resolve(ok(created));
    const result = await pending;
    expect(result).toEqual({ ok: true, value: created });
    expect(harness.controller.getSnapshot().creating).toBe(false);
    expect(harness.ids()[0]).toBe(docIdOf(5));
    expect(harness.calls).toContain(
      `createDoc ${acmeWorkspace.id} ${JSON.stringify({ folderId: folderIdOf(1) })}`,
    );
  });

  it("refuses a title or folder name the server would not store, without asking it", async () => {
    const harness = await setup({ autoList: listOf([docOf(1)], [folderOf(1, "Board prep")]) });
    harness.bind(acme);
    await settle();
    expect(await harness.controller.renameDoc(docIdOf(1), "x".repeat(201))).toEqual({
      ok: false,
      problem: "A title can be at most 200 characters.",
    });
    const folderProblem = { ok: false, problem: "A folder name needs 1 to 100 characters." };
    expect(await harness.controller.createFolder("x".repeat(101))).toEqual(folderProblem);
    expect(await harness.controller.createFolder("   ")).toEqual(folderProblem);
    expect(await harness.controller.renameFolder(folderIdOf(1), "x".repeat(101))).toEqual(
      folderProblem,
    );
    expect(await harness.controller.renameFolder(folderIdOf(1), "")).toEqual(folderProblem);
    expect(harness.calls.filter((call) => !call.startsWith("listDocs"))).toEqual([]);

    // The longest of each is sent, trimmed.
    harness.answers.renameDoc = now(ok(docOf(1, { title: "x".repeat(200) })));
    harness.answers.createDocFolder = now(ok(folderOf(2, "y".repeat(100))));
    await harness.controller.renameDoc(docIdOf(1), ` ${"x".repeat(200)} `);
    await harness.controller.createFolder(` ${"y".repeat(100)} `);
    expect(harness.calls).toContain(`renameDoc ${docIdOf(1)} ${"x".repeat(200)}`);
    expect(harness.calls).toContain(`createDocFolder ${"y".repeat(100)}`);
  });

  it("says a refused name needs checking, never in a workspace's words", async () => {
    const harness = await setup({ autoList: listOf([], [folderOf(1, "Board prep")]) });
    harness.bind(acme);
    await settle();
    harness.answers.renameDocFolder = now(refused("InvalidWorkspaceRequest"));
    expect(await harness.controller.renameFolder(folderIdOf(1), "Kestrel")).toEqual({
      ok: false,
      problem: "That didn't work. Check what you entered and try again.",
    });
  });

  it("renames and moves a doc as the server answered, and saves the copy", async () => {
    const harness = await setup({ autoList: listOf([docOf(1), docOf(2)]) });
    harness.bind(acme);
    await settle();
    harness.serve([docOf(1, { title: "Plan" }), docOf(2)]);
    harness.answers.renameDoc = now(ok(docOf(1, { title: "Plan" })));
    expect(await harness.controller.renameDoc(docIdOf(1), " Plan ")).toMatchObject({ ok: true });
    expect(harness.calls).toContain(`renameDoc ${docIdOf(1)} Plan`);
    expect(harness.controller.getSnapshot().docs[0]?.title).toBe("Plan");
    harness.serve([docOf(1, { title: "Plan" }), docOf(2, { folderId: folderIdOf(1) })]);
    harness.answers.moveDoc = now(ok(docOf(2, { folderId: folderIdOf(1) })));
    expect(await harness.controller.moveDoc(docIdOf(2), folderIdOf(1))).toMatchObject({ ok: true });
    expect(harness.controller.getSnapshot().docs[1]?.folderId).toBe(folderIdOf(1));
    harness.serve([docOf(1, { title: "Plan" }), docOf(2)]);
    harness.answers.moveDoc = now(ok(docOf(2)));
    await harness.controller.moveDoc(docIdOf(2), null);
    expect(harness.calls).toContain(`moveDoc ${docIdOf(2)} null`);
    await settle();
    const saved = await harness.cache.loadCachedDocMeta({
      accountId: ada.id,
      workspaceId: acmeWorkspace.id,
      docId: docIdOf(1),
    });
    expect(saved?.title).toBe("Plan");
  });

  it("deletes a doc, and its open screen and copy on the phone with it", async () => {
    const harness = await setup({ autoList: listOf([docOf(1), docOf(2)]) });
    harness.bind(acme);
    await settle();
    harness.serve([docOf(2)]);
    harness.answers.deleteDoc = now(ok({ _tag: "DocDeleted", id: docIdOf(1) }));
    expect(await harness.controller.deleteDoc(docIdOf(1))).toEqual({ ok: true, value: undefined });
    expect(harness.ids()).toEqual([docIdOf(2)]);
    expect(harness.forgotten).toEqual([docIdOf(1)]);
  });

  it("keeps a doc and says why when deleting it is refused", async () => {
    const harness = await setup({ autoList: listOf([bramsDocOf(1, "view")]) });
    harness.bind(acme);
    await settle();
    harness.answers.deleteDoc = now(refused("DocActionNotAllowed"));
    const result = await harness.controller.deleteDoc(docIdOf(1));
    expect(result).toEqual({ ok: false, problem: "Your access to this doc can't do that." });
    expect(harness.ids()).toEqual([docIdOf(1)]);
    expect(harness.forgotten).toEqual([]);
  });

  it("creates, renames and deletes folders; a deleted folder's docs stay at the top of Private", async () => {
    const boardPrep = folderOf(1, "Board prep");
    const harness = await setup({
      autoList: listOf([docOf(1, { folderId: boardPrep.id }), docOf(2)], [boardPrep]),
    });
    harness.bind(acme);
    await settle();
    const docs = [docOf(1, { folderId: boardPrep.id }), docOf(2)];
    harness.serve(docs, [boardPrep, folderOf(2, "Kestrel")]);
    harness.answers.createDocFolder = now(ok(folderOf(2, "Kestrel")));
    expect(await harness.controller.createFolder(" Kestrel ")).toMatchObject({ ok: true });
    expect(harness.calls).toContain("createDocFolder Kestrel");
    expect(harness.controller.getSnapshot().folders.map(({ name }) => name)).toEqual([
      "Board prep",
      "Kestrel",
    ]);
    harness.serve(docs, [boardPrep, folderOf(2, "Kestrel Freight")]);
    harness.answers.renameDocFolder = now(ok(folderOf(2, "Kestrel Freight")));
    await harness.controller.renameFolder(folderIdOf(2), "Kestrel Freight");
    expect(harness.controller.getSnapshot().folders[1]?.name).toBe("Kestrel Freight");
    harness.serve([docOf(1), docOf(2)], [folderOf(2, "Kestrel Freight")]);
    harness.answers.deleteDocFolder = now(
      ok({ _tag: "DocFolderDeleted", id: boardPrep.id, movedDocIds: [docIdOf(1)] }),
    );
    expect(await harness.controller.deleteFolder(boardPrep.id)).toEqual({
      ok: true,
      value: undefined,
    });
    const snapshot = harness.controller.getSnapshot();
    expect(snapshot.folders.map(({ id }) => id)).toEqual([folderIdOf(2)]);
    expect(snapshot.docs.map(({ id, folderId }) => [id, folderId])).toEqual([
      [docIdOf(1), null],
      [docIdOf(2), null],
    ]);
  });

  it("never lets a list read that started before a write undo it", async () => {
    const harness = await setup();
    harness.bind(acme);
    await harness.answerList(ok(listOf([docOf(1)])));
    harness.docsChanged();
    // The rename lands while that read is on its way.
    harness.answers.renameDoc = now(ok(docOf(1, { title: "Plan" })));
    await harness.controller.renameDoc(docIdOf(1), "Plan");
    await harness.answerList(ok(listOf([docOf(1)])));
    expect(harness.controller.getSnapshot().docs[0]?.title).toBe("Plan");
    // It is read again, and the server's newer list is shown.
    await harness.answerList(ok(listOf([docOf(1, { title: "Plan" })])));
    expect(harness.controller.getSnapshot().docs[0]?.title).toBe("Plan");
  });

  it("answers a write that finished after a workspace switch as switched, changing nothing", async () => {
    const harness = await setup({ autoList: listOf([docOf(1)]) });
    harness.bind(acme);
    await settle();
    const answer = deferred<ApiResult<Doc>>();
    harness.answers.renameDoc = () => answer.promise;
    const pending = harness.controller.renameDoc(docIdOf(1), "Plan");
    harness.bind(design);
    answer.resolve(ok(docOf(1, { title: "Plan" })));
    expect(await pending).toEqual({
      ok: false,
      problem: "You switched workspace or account before this finished.",
    });
    await settle();
    expect(harness.controller.getSnapshot().docs[0]?.title).toBe("Doc 1");
  });

  it("keeps a write that finished after only the account's token changed", async () => {
    const harness = await setup({ autoList: listOf([docOf(1)]) });
    harness.bind(acme);
    await settle();
    const answer = deferred<ApiResult<Doc>>();
    harness.answers.renameDoc = () => answer.promise;
    const pending = harness.controller.renameDoc(docIdOf(1), "Plan");
    harness.bind({ ...acme, token: "t-ada-2" });
    harness.serve([docOf(1, { title: "Plan" })]);
    answer.resolve(ok(docOf(1, { title: "Plan" })));
    expect(await pending).toEqual({ ok: true, value: docOf(1, { title: "Plan" }) });
    expect(harness.controller.getSnapshot().docs[0]?.title).toBe("Plan");
  });

  it("never brings back what a newer read says is gone, from an answer that came late", async () => {
    const plans = folderOf(1, "Plans");
    const harness = await setup({ autoList: listOf([docOf(1), docOf(2)], [plans]) });
    harness.bind(acme);
    await settle();
    const made = deferred<ApiResult<DocFolder>>();
    const moved = deferred<ApiResult<Doc>>();
    harness.answers.createDocFolder = () => made.promise;
    harness.answers.moveDoc = () => moved.promise;
    const making = harness.controller.createFolder("Drafts");
    const moving = harness.controller.moveDoc(docIdOf(1), plans.id);
    const sentAt = nextNumber();
    // Since then doc 1 went to the top again, and doc 2 and both folders went, on another device.
    harness.serve([docOf(1)], []);
    harness.docsChanged();
    await settle();
    made.resolve(ok(folderOf(2, "Drafts")));
    moved.resolve(ok(docOf(1, { folderId: plans.id })));
    expect([(await making).ok, (await moving).ok]).toEqual([true, true]);
    await harness.controller.keepDoc(docOf(2), sentAt);
    const { docs, folders } = harness.controller.getSnapshot();
    expect(docs).toEqual([docOf(1)]);
    expect(folders).toEqual([]);
  });

  it("never brings back a doc its Space's page no longer has, from a rename that answers late", async () => {
    const inLaunch = docOf(1, { spaceId: "s-launch", isShared: true });
    const offline = { ok: false, error: { kind: "offline", reason: "network" } } as const;
    const harness = await setup();
    harness.bind(acme);
    await harness.answerList(ok(listOf([inLaunch])));
    harness.controller.keepSpaceDocs("s-launch", [inLaunch], nextNumber());
    const renamed = deferred<ApiResult<Doc>>();
    harness.answers.renameDoc = () => renamed.promise;
    const renaming = harness.controller.renameDoc(docIdOf(1), "Plan");
    // Someone deletes it, and the Space's page is read before the docs list, which fails.
    harness.controller.keepSpaceDocs("s-launch", [], nextNumber());
    await harness.answerList(offline);
    expect(harness.controller.getSnapshot().docs).toEqual([]);
    renamed.resolve(ok({ ...inLaunch, title: "Plan" }));
    await settle();
    await harness.answerList(offline);
    expect((await renaming).ok).toBe(true);
    expect(harness.controller.getSnapshot().docs).toEqual([]);
  });

  it("keeps the later of two moves of a doc when the earlier one answers last", async () => {
    const [plans, drafts] = [folderOf(1, "Plans"), folderOf(2, "Drafts")];
    const harness = await setup({ autoList: listOf([docOf(1)], [plans, drafts]) });
    harness.bind(acme);
    await settle();
    const first = deferred<ApiResult<Doc>>();
    harness.answers.moveDoc = () => first.promise;
    const earlier = harness.controller.moveDoc(docIdOf(1), plans.id);
    const inDrafts = docOf(1, { folderId: drafts.id });
    harness.answers.moveDoc = now(ok(inDrafts));
    harness.serve([inDrafts], [plans, drafts]);
    await harness.controller.moveDoc(docIdOf(1), drafts.id);
    first.resolve(ok(docOf(1, { folderId: plans.id })));
    await earlier;
    expect(harness.controller.getSnapshot().docs).toEqual([inDrafts]);
  });

  it("never shows a deleted doc's unsent dot again after a list read during the delete", async () => {
    const forgetting = deferred<undefined>();
    const harness = await setup({
      autoList: listOf([docOf(1), docOf(2)]),
      forgetting: forgetting.promise.then(() => undefined),
    });
    await harness.cache.appendUnsentDocUpdate(
      { accountId: ada.id, workspaceId: acmeWorkspace.id, docId: docIdOf(1) },
      new Uint8Array([1]),
      1,
    );
    harness.bind(acme);
    await settle();
    expect(harness.controller.getSnapshot().unsentDocIds).toEqual([docIdOf(1)]);
    harness.serve([docOf(2)]);
    harness.answers.deleteDoc = now(ok({ _tag: "DocDeleted", id: docIdOf(1) }));
    const deleting = harness.controller.deleteDoc(docIdOf(1));
    // The list read after the delete still finds the doc's edits on the phone.
    await settle();
    expect(harness.controller.getSnapshot().unsentDocIds).toEqual([docIdOf(1)]);
    forgetting.resolve(undefined);
    await deleting;
    expect(harness.controller.getSnapshot().unsentDocIds).toEqual([]);
  });

  it("refuses writes while no workspace is bound", async () => {
    const harness = await setup();
    expect(await harness.controller.deleteDoc(docIdOf(1))).toEqual({
      ok: false,
      problem: "You're no longer in this workspace.",
    });
  });

  it("lets go of the workspace and the room's notices when stopped", async () => {
    const harness = await setup();
    harness.bind(acme);
    await harness.answerList(ok(listOf([])));
    harness.controller.stop();
    harness.docsChanged();
    await settle();
    expect(harness.waitingLists()).toEqual([]);
    expect(harness.calls.filter((call) => call.startsWith("listDocs"))).toHaveLength(1);
  });
});
