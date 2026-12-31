import {
  type ClosedDocAgentRuns,
  docAgentRunLine,
  type DocAgentRunDetailShown,
} from "@zeke/shared/docAgentRunsView";
import { docAgentUndoWaitsWords } from "@zeke/shared/docAgentRunWords";
import type { DocSessionState } from "@zeke/doc-sync";
import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToBase64 } from "../src/lib/base64.ts";
import {
  encodeMessage,
  type EditorToNativeMessage,
  type NativeToEditorMessage,
  readNativeToEditor,
} from "../src/lib/docEditorBridge.ts";
import type { DocsAnswer } from "../src/lib/docs.ts";
import type { ActionResult } from "../src/state/workspaceController.ts";
import type { Doc, DocDetails } from "../src/lib/wire.ts";
import { docTooLargeNotice, docUnsupportedNotice } from "../src/lib/docScreenModel.ts";
import {
  createDocEditorLink,
  type DocEditorLinkDocs,
  docProblemCopy,
  type LinkedDocSync,
} from "../src/state/docEditorLink.ts";
import { phoneDocNotices } from "../src/state/docSyncController.ts";
import type { DocCommentResult, OpenDocOptions } from "../src/state/docServices.ts";
import type { DocComment, DocCommentList } from "../src/lib/wire.ts";
import {
  otherRunId,
  runDetail,
  runId,
  runMark,
  runShown,
  undoneButOne,
} from "./docAgentRunSamples.ts";
import { commentOf, firstCommentId, listOf, secondCommentId } from "./docCommentSamples.ts";
import { createDocMedia } from "../src/state/docMedia.ts";
import {
  fakeDocImageFiles,
  fakeDocMediaApi,
  imageId,
  otherImageId,
  pageId,
  pngBytes,
  previewOf,
  uploadedOf,
} from "./docMediaFakes.ts";
import { docImageCopy, imageDataUrlOf } from "../src/lib/docMediaModel.ts";
import { acmeWorkspace, settle } from "./fakes.ts";

const docId = "2f6c1d5e-8a3b-4c7d-9e0f-1a2b3c4d5e6f";
const editedAt = "2026-12-12T10:00:00.000Z";
const now = Date.parse(editedAt);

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
  createdAt: editedAt,
  updatedAt: editedAt,
  editedAt,
};

const details: DocDetails = {
  ...plans,
  _tag: "DocDetails",
  kind: "doc",
  spaceId: null,
  isShared: true,
  isOwner: false,
  ownerImage: null,
  entries: [],
  publicLink: null,
};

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

const noop = () => undefined;

/** A promise the test resolves when it chooses. */
const deferred = <A>() => {
  let resolve: (value: A) => void = noop;
  const promise = new Promise<A>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
};

const sameCopy = () => Promise.resolve({ update: Uint8Array.of(7, 7), state: liveState() });
const noCopy = () => Promise.reject(new Error("closed"));

const refuseSave = (): Promise<DocsAnswer<Doc>> =>
  Promise.resolve({ status: "error", message: "Not in this test." });

const fakeSync = (options: { readonly flushPending?: () => Promise<boolean> } = {}) => {
  const applied: Array<Uint8Array> = [];
  /** The page's cursors given to the sync, as `[anchor, head]`. */
  const cursorsSent: Array<readonly [string | null, string | null]> = [];
  let copies = 0;
  let closes = 0;
  let discards = 0;
  const saves: Array<string> = [];
  let saveAnswer: () => Promise<DocsAnswer<Doc>> = refuseSave;
  let copy: () => Promise<{ readonly update: Uint8Array; readonly state: DocSessionState }> =
    sameCopy;
  const sync: LinkedDocSync = {
    applyLocalUpdate: (update) => {
      applied.push(update);
    },
    currentCopy: () => {
      copies += 1;
      return copy();
    },
    sendCursor: (anchor, head) => {
      cursorsSent.push([anchor, head]);
    },
    flushPending: options.flushPending ?? (() => Promise.resolve(true)),
    close: () => {
      closes += 1;
      return Promise.resolve();
    },
    saveUnsentCopy: (title) => {
      saves.push(title);
      return saveAnswer();
    },
    discardUnsent: () => {
      discards += 1;
      return Promise.resolve();
    },
  };
  return {
    sync,
    applied,
    cursorsSent,
    saves,
    copies: () => copies,
    closes: () => closes,
    discards: () => discards,
    /** What the next "Save as a new private doc" answers. */
    answerSaves: (answer: () => Promise<DocsAnswer<Doc>>) => {
      saveAnswer = answer;
    },
    failCopies: () => {
      copy = noCopy;
    },
  };
};

/** The signed-in person in these tests: the `accountId` of `liveState`. */
const viewer = "ada";

const setup = (
  options: {
    readonly listed?: Doc;
    readonly agentRuns?: ReadonlyArray<DocAgentRunDetailShown>;
    readonly undoAgentRun?: (runId: string) => DocAgentRunDetailShown;
    readonly closedAgentRuns?: ClosedDocAgentRuns;
  } = {},
) => {
  let agentRuns = options.agentRuns ?? [];
  let agentRunLists = 0;
  const agentRunsChanged = new Set<(docId: string | null) => void>();
  const closedAgentRuns: Array<ClosedDocAgentRuns> = [];
  const copied: Array<string> = [];
  const posted: Array<NativeToEditorMessage> = [];
  const links: Array<string> = [];
  const requests: Array<OpenDocOptions> = [];
  const opening = deferred<LinkedDocSync | null>();
  const detailsAnswers: Array<ReturnType<typeof deferred<ActionResult<DocDetails>>>> = [];
  const docsChanged = new Set<() => void>();
  let versionLists = 0;
  const commentsChanged = new Set<(docId: string) => void>();
  const commentLists: Array<ReturnType<typeof deferred<DocCommentResult<DocCommentList>>>> = [];
  const commentWrites: Array<ReturnType<typeof deferred<DocCommentResult<DocComment>>>> = [];
  const renames: Array<{
    readonly title: string;
    readonly answer: ReturnType<typeof deferred<ActionResult<Doc>>>;
  }> = [];
  const mediaApi = fakeDocMediaApi();
  const imageFiles = fakeDocImageFiles();
  const media = createDocMedia({
    api: mediaApi.api,
    files: imageFiles.files,
    binding: () => ({ accountId: viewer, workspaceId: acmeWorkspace.id, token: "session-secret" }),
    onSessionEnded: () => undefined,
  });
  const docs: DocEditorLinkDocs = {
    media,
    openDoc: (request) => {
      requests.push(request);
      return opening.promise;
    },
    listedDoc: () => Promise.resolve(options.listed),
    viewerId: () => viewer,
    docDetails: () => {
      const answer = deferred<ActionResult<DocDetails>>();
      detailsAnswers.push(answer);
      return answer.promise;
    },
    renameDoc: (_docId, title) => {
      const answer = deferred<ActionResult<Doc>>();
      renames.push({ title, answer });
      return answer.promise;
    },
    onDocsChanged: (listener) => {
      docsChanged.add(listener);
      return () => {
        docsChanged.delete(listener);
      };
    },
    listDocComments: () => {
      const answer = deferred<DocCommentResult<DocCommentList>>();
      commentLists.push(answer);
      return answer.promise;
    },
    createDocComment: () => {
      const answer = deferred<DocCommentResult<DocComment>>();
      commentWrites.push(answer);
      return answer.promise;
    },
    replyToDocComment: () => Promise.resolve({ ok: false, problem: "Not in these tests." }),
    setDocCommentResolved: () => {
      const answer = deferred<DocCommentResult<DocComment>>();
      commentWrites.push(answer);
      return answer.promise;
    },
    onDocCommentsChanged: (listener) => {
      commentsChanged.add(listener);
      return () => {
        commentsChanged.delete(listener);
      };
    },
    listDocAgentRuns: () => {
      agentRunLists += 1;
      return Promise.resolve({ ok: true, value: { runs: agentRuns.map(({ run }) => run) } });
    },
    getDocAgentRun: (_docId, id) => {
      const found = agentRuns.find(({ run }) => run.id === id);
      return Promise.resolve(
        found === undefined ? { ok: false, problem: "Gone." } : { ok: true, value: found },
      );
    },
    undoDocAgentRun: (_docId, id) => {
      const undone = options.undoAgentRun?.(id);
      if (undone === undefined) return Promise.resolve({ ok: false, problem: "No room." });
      agentRuns = agentRuns.map((each) => (each.run.id === id ? undone : each));
      return Promise.resolve({ ok: true, value: undone });
    },
    onDocAgentRunsChanged: (listener) => {
      agentRunsChanged.add(listener);
      return () => {
        agentRunsChanged.delete(listener);
      };
    },
    closedDocAgentRuns: () => Promise.resolve(options.closedAgentRuns ?? {}),
    keepClosedDocAgentRuns: (_docId, closed) => closedAgentRuns.push(closed),
    listDocVersions: () => {
      versionLists += 1;
      return Promise.resolve({ ok: true, value: { _tag: "DocVersionList", versions: [] } });
    },
    getDocVersion: () => Promise.resolve({ ok: false, problem: "Not in these tests." }),
    copyDocVersion: () => Promise.resolve({ ok: false, problem: "Not in these tests." }),
  };
  const link = createDocEditorLink({
    docId,
    docs,
    post: (text) => {
      const message = readNativeToEditor(text);
      if (message === undefined) throw new Error(`Not a message: ${text}`);
      posted.push(message);
    },
    openLink: (href) => links.push(href),
    copyText: (text) => copied.push(text),
    theme: "light",
    now,
  });
  const fromPage = (message: EditorToNativeMessage) => link.receive(encodeMessage(message));
  /** The doc's sync told the editor its copy, as `openDocSync` does before it answers. */
  const snapshot = (bytes: Uint8Array, state = liveState()) =>
    requests.at(-1)?.listener.snapshot(bytes, state);
  return {
    link,
    copied,
    closedAgentRuns,
    agentRunLists: () => agentRunLists,
    /** Agents changed the doc: the server lists `next` now, and the room says so. */
    changeAgentRuns: (next: ReadonlyArray<DocAgentRunDetailShown>, changedDocId: string | null) => {
      agentRuns = next;
      for (const listener of agentRunsChanged) listener(changedDocId);
    },
    isHearingAgentRuns: () => agentRunsChanged.size > 0,
    posted,
    links,
    requests,
    opening,
    mediaApi,
    imageFiles,
    /** The first details, asked on start. */
    detailsAnswer: {
      resolve: (value: ActionResult<DocDetails>) => detailsAnswers[0]?.resolve(value),
    },
    detailsAnswers,
    /** The workspace's room said its docs changed. */
    docsChanged: () => {
      for (const listener of docsChanged) listener();
    },
    docsChangedListeners: () => docsChanged.size,
    commentLists,
    commentWrites,
    commentsChangedListeners: () => commentsChanged.size,
    /** The room said this doc's comments changed. */
    commentsChanged: () => {
      for (const listener of commentsChanged) listener(docId);
    },
    /** Answers the latest comments list asked. */
    answerComments: async (...comments: ReadonlyArray<DocComment>) => {
      commentLists.at(-1)?.resolve({ ok: true, value: listOf(...comments) });
      await settle();
    },
    commentMessages: () =>
      posted.filter((message) => message.type === "comments" || message.type === "scrollToComment"),
    renames,
    /** How many times Version history was asked of the server. */
    versionLists: () => versionLists,
    fromPage,
    snapshot,
    snapshots: () => posted.filter((message) => message.type === "snapshot"),
    configs: () => posted.flatMap((message) => (message.type === "config" ? [message.config] : [])),
  };
};

/** Opens the doc and shows it on a ready page. */
const opened = async (context: ReturnType<typeof setup>) => {
  const sync = fakeSync();
  context.link.start();
  context.snapshot(Uint8Array.of(1, 2, 3));
  context.opening.resolve(sync.sync);
  await settle();
  context.fromPage({ type: "ready" });
  return sync;
};

describe("the doc screen's link to its page", () => {
  it("holds the doc until the page is ready, then gives it the snapshot and the screen's config", async () => {
    const context = setup({ listed: plans });
    context.link.start();
    await settle();
    context.snapshot(Uint8Array.of(1, 2, 3));
    expect(context.posted).toEqual([]);
    context.fromPage({ type: "ready" });
    expect(context.posted).toHaveLength(1);
    const [sent] = context.snapshots();
    expect(sent?.type === "snapshot" && base64ToBytes(sent.update)).toEqual(Uint8Array.of(1, 2, 3));
    expect(sent?.type === "snapshot" && sent.config).toEqual({
      mode: "edit",
      showComments: true,
      theme: "light",
      placeholder: "Start writing…",
      title: "Fernhill launch plan",
      meta: "Private · Edited just now",
    });
    expect(context.link.view()).toMatchObject({ pill: null, notice: null, pageKey: 0 });
  });

  it("gives the page's edits to the sync once it is open, and drops malformed ones", async () => {
    const context = setup();
    context.link.start();
    context.fromPage({ type: "update", update: bytesToBase64(Uint8Array.of(9)) });
    context.snapshot(Uint8Array.of(1));
    const sync = fakeSync();
    context.opening.resolve(sync.sync);
    await settle();
    context.fromPage({ type: "update", update: bytesToBase64(Uint8Array.of(4, 5)) });
    context.link.receive('{"type":"update","update":"A=AA"}');
    context.link.receive("not json");
    expect(sync.applied).toEqual([Uint8Array.of(4, 5)]);
  });

  it("loads a new page after iOS ends the page's process, and gives it the doc's whole copy", async () => {
    const context = setup({ listed: plans });
    const sync = await opened(context);
    context.fromPage({ type: "focus", focused: true, body: true });
    expect(context.link.view().editing).toBe(true);
    const before = context.posted.length;

    context.link.pageEnded();
    expect(context.link.view()).toMatchObject({ editing: false, pageKey: 1 });
    context.requests[0]?.listener.update(Uint8Array.of(8));
    expect(context.posted).toHaveLength(before);

    context.fromPage({ type: "ready" });
    await settle();
    expect(sync.copies()).toBe(1);
    const last = context.posted.at(-1);
    expect(last?.type === "snapshot" && base64ToBytes(last.update)).toEqual(Uint8Array.of(7, 7));

    // A later `ready` of the same page asks for nothing again.
    context.fromPage({ type: "ready" });
    await settle();
    expect(sync.copies()).toBe(1);
  });

  it("gives a page that loaded again before the doc opened its copy once the doc opens", async () => {
    const context = setup();
    context.link.start();
    context.snapshot(Uint8Array.of(1));
    context.link.pageEnded();
    context.fromPage({ type: "ready" });
    expect(context.snapshots()).toEqual([]);
    const sync = fakeSync();
    context.opening.resolve(sync.sync);
    await settle();
    expect(sync.copies()).toBe(1);
    expect(context.snapshots()).toHaveLength(1);
  });

  it("needs no copy when the doc's own snapshot came after the page ended", async () => {
    const context = setup();
    context.link.start();
    context.link.pageEnded();
    context.snapshot(Uint8Array.of(1));
    const sync = fakeSync();
    context.opening.resolve(sync.sync);
    await settle();
    context.fromPage({ type: "ready" });
    await settle();
    expect(sync.copies()).toBe(0);
    expect(context.snapshots()).toHaveLength(1);
  });

  it("says the doc could not be shown when its copy cannot be read", async () => {
    const context = setup();
    const sync = await opened(context);
    sync.failCopies();
    context.link.pageEnded();
    context.fromPage({ type: "ready" });
    await settle();
    expect(context.link.view().notice?.text).toBe(docProblemCopy.page);
  });

  it("says the doc could not be opened, unless the screen already left", async () => {
    const context = setup();
    context.link.start();
    context.opening.resolve(null);
    await settle();
    expect(context.link.view().notice?.text).toBe(docProblemCopy.notOpen);

    const left = setup();
    const stop = left.link.start();
    stop();
    left.opening.resolve(null);
    await settle();
    expect(left.link.view().notice).toBeNull();
  });

  it("closes the doc on leaving, and one that opens after the screen left", async () => {
    const context = setup();
    const stop = context.link.start();
    const sync = fakeSync();
    context.opening.resolve(sync.sync);
    await settle();
    stop();
    expect(sync.closes()).toBe(1);
    expect(context.requests[0]?.signal?.aborted).toBe(true);

    const early = setup();
    const leave = early.link.start();
    leave();
    const late = fakeSync();
    early.opening.resolve(late.sync);
    await settle();
    expect(late.closes()).toBe(1);
  });

  it("renames only for an editor, through the server", async () => {
    const context = setup({ listed: { ...plans, role: "comment" } });
    context.link.start();
    context.snapshot(Uint8Array.of(1), liveState({ role: "comment", canEdit: false }));
    await settle();
    expect(context.link.view().pill).toBe("comment");
    context.fromPage({ type: "rename", title: "Kestrel plan" });
    expect(context.renames).toEqual([]);

    const editor = setup({ listed: plans });
    await opened(editor);
    editor.fromPage({ type: "rename", title: "  Fernhill launch plan " });
    expect(editor.renames).toEqual([]);
    editor.fromPage({ type: "rename", title: "" });
    expect(editor.renames.map(({ title }) => title)).toEqual([""]);
    editor.renames[0]?.answer.resolve({ ok: true, value: { ...plans, title: "" } });
    await settle();
    expect(editor.link.view().config.title).toBe("");
  });

  it("sends one rename at a time, and the latest title asked meanwhile once it answers", async () => {
    const context = setup({ listed: plans });
    await opened(context);
    context.fromPage({ type: "rename", title: "Kestrel plan" });
    context.fromPage({ type: "rename", title: "Kestrel plan v1" });
    context.fromPage({ type: "rename", title: "Kestrel plan v2" });
    expect(context.renames.map(({ title }) => title)).toEqual(["Kestrel plan"]);
    expect(context.link.view().config.title).toBe("Kestrel plan v2");
    context.renames[0]?.answer.resolve({ ok: true, value: { ...plans, title: "Kestrel plan" } });
    await settle();
    // The page keeps the person's latest title while the server catches up.
    expect(context.configs().at(-1)?.title).toBe("Kestrel plan v2");
    expect(context.renames.map(({ title }) => title)).toEqual(["Kestrel plan", "Kestrel plan v2"]);
    context.renames[1]?.answer.resolve({ ok: true, value: { ...plans, title: "Kestrel plan v2" } });
    await settle();
    expect(context.link.view().config.title).toBe("Kestrel plan v2");

    // The first details, asked before the renames, answer last: their title is older.
    context.detailsAnswer.resolve({ ok: true, value: details });
    await settle();
    expect(context.link.view().config).toMatchObject({
      title: "Kestrel plan v2",
      meta: "Shared by Ada · Edited just now",
    });
    expect(context.configs().at(-1)?.title).toBe("Kestrel plan v2");
  });

  it("sends a title changed back while the change is with the server, and ends on it", async () => {
    const context = setup({ listed: plans });
    await opened(context);
    context.fromPage({ type: "rename", title: "Kestrel plan" });
    context.fromPage({ type: "rename", title: "Fernhill launch plan" });
    expect(context.renames.map(({ title }) => title)).toEqual(["Kestrel plan"]);
    context.renames[0]?.answer.resolve({ ok: true, value: { ...plans, title: "Kestrel plan" } });
    await settle();
    expect(context.renames.map(({ title }) => title)).toEqual([
      "Kestrel plan",
      "Fernhill launch plan",
    ]);
    expect(context.configs().at(-1)?.title).toBe("Fernhill launch plan");
    context.renames[1]?.answer.resolve({ ok: true, value: plans });
    await settle();
    expect(context.link.view().config.title).toBe("Fernhill launch plan");
    expect(context.configs().at(-1)?.title).toBe("Fernhill launch plan");
  });

  it("sends nothing more when a refused rename's reversal is the server's title", async () => {
    const context = setup({ listed: plans });
    await opened(context);
    context.fromPage({ type: "rename", title: "Kestrel plan" });
    context.fromPage({ type: "rename", title: "Fernhill launch plan" });
    context.renames[0]?.answer.resolve({ ok: false, problem: "Zeke couldn't rename this doc." });
    await settle();
    expect(context.renames).toHaveLength(1);
    expect(context.link.view()).toMatchObject({ notice: null });
    expect(context.link.view().config.title).toBe("Fernhill launch plan");
  });

  it("reads the doc's details again when the workspace's docs change: a teammate's rename shows", async () => {
    const context = setup({ listed: plans });
    const stop = context.link.start();
    context.snapshot(Uint8Array.of(1));
    context.opening.resolve(fakeSync().sync);
    await settle();
    context.fromPage({ type: "ready" });
    context.detailsAnswer.resolve({ ok: true, value: details });
    await settle();

    context.docsChanged();
    expect(context.detailsAnswers).toHaveLength(2);
    context.detailsAnswers[1]?.resolve({ ok: true, value: { ...details, title: "Bram's plan" } });
    await settle();
    expect(context.configs().at(-1)?.title).toBe("Bram's plan");

    // An older answer never replaces a newer one's.
    context.docsChanged();
    context.docsChanged();
    context.detailsAnswers[3]?.resolve({ ok: true, value: { ...details, title: "Newest" } });
    await settle();
    context.detailsAnswers[2]?.resolve({ ok: true, value: { ...details, title: "Older" } });
    await settle();
    expect(context.link.view().config.title).toBe("Newest");

    stop();
    expect(context.docsChangedListeners()).toBe(0);
  });

  it("keeps the person's own rename over details read while it is with the server", async () => {
    const context = setup({ listed: plans });
    await opened(context);
    context.detailsAnswer.resolve({ ok: true, value: details });
    await settle();
    context.fromPage({ type: "rename", title: "Kestrel plan" });
    // Someone else changed the docs (or this rename did): details asked mid-rename.
    context.docsChanged();
    context.detailsAnswers[1]?.resolve({
      ok: true,
      value: { ...details, title: "Fernhill launch plan", sharedChannels: [] },
    });
    await settle();
    expect(context.link.view().config.title).toBe("Kestrel plan");
    context.renames[0]?.answer.resolve({ ok: true, value: { ...plans, title: "Kestrel plan" } });
    await settle();
    expect(context.link.view().config.title).toBe("Kestrel plan");

    // The rename's own notice: details read after it settled carry its title, or a newer one.
    context.docsChanged();
    context.detailsAnswers[2]?.resolve({ ok: true, value: { ...details, title: "Bram's plan" } });
    await settle();
    expect(context.link.view().config.title).toBe("Bram's plan");
  });

  it("takes the details' title when nothing was renamed since", async () => {
    const context = setup({ listed: plans });
    await opened(context);
    context.detailsAnswer.resolve({ ok: true, value: { ...details, title: "Kestrel plan" } });
    await settle();
    expect(context.configs().at(-1)?.title).toBe("Kestrel plan");
  });

  it("shows why a rename failed, and gives the page its title back", async () => {
    const context = setup({ listed: plans });
    await opened(context);
    context.fromPage({ type: "rename", title: "Kestrel plan" });
    const before = context.configs().length;
    context.renames[0]?.answer.resolve({
      ok: false,
      problem: "This doc isn't available any more.",
    });
    await settle();
    expect(context.link.view().notice?.text).toBe("This doc isn't available any more.");
    expect(context.configs().slice(before).at(-1)?.title).toBe("Fernhill launch plan");
  });

  it("opens tapped links, shows Done while focused, and reports the page's errors", async () => {
    const context = setup({ listed: plans });
    await opened(context);
    context.fromPage({ type: "openLink", href: "https://fernhill.example" });
    expect(context.links).toEqual(["https://fernhill.example"]);
    context.fromPage({ type: "focus", focused: true, body: true });
    expect(context.link.view().editing).toBe(true);
    context.link.blur();
    expect(context.posted.at(-1)).toEqual({ type: "blur" });
    context.fromPage({ type: "focus", focused: false, body: false });
    expect(context.link.view().editing).toBe(false);
    context.fromPage({ type: "error", reason: "render" });
    expect(context.link.view().notice?.text).toBe(docProblemCopy.page);
  });

  it("gives the page a new config when the theme, the minute or the sync state changes", async () => {
    const context = setup({ listed: plans });
    await opened(context);
    let changes = 0;
    const stop = context.link.subscribe(() => {
      changes += 1;
    });
    context.link.setLook("dark", now + 2 * 60_000);
    expect(context.configs().at(-1)).toMatchObject({
      theme: "dark",
      meta: "Private · Edited 2m ago",
    });
    const sent = context.configs().length;
    context.link.setLook("dark", now + 2 * 60_000);
    expect(context.configs()).toHaveLength(sent);

    context.requests[0]?.listener.state(liveState({ status: "offline", canEdit: true }));
    expect(context.link.view().pill).toBe("offline");
    context.requests[0]?.listener.state(liveState({ canEdit: false }));
    expect(context.configs().at(-1)?.mode).toBe("comment");
    stop();
    expect(changes).toBe(3);
  });
});

const viewDetails: DocDetails = { ...details, role: "view" };
const commentDetails: DocDetails = { ...details, role: "comment" };

const quoted = {
  from: 9,
  to: 16,
  text: "Freight",
  anchor: { start: "AQIDBAUGBwgJ", end: "CgsMDQ4PEBES" },
} as const;

/** Opens the doc for someone with `role`, as the server's details say. */
const openedAs = async (role: "edit" | "comment" | "view") => {
  const context = setup({ listed: plans });
  const sync = await opened(context);
  const roleDetails = role === "edit" ? details : role === "comment" ? commentDetails : viewDetails;
  context.detailsAnswer.resolve({ ok: true, value: roleDetails });
  context.requests[0]?.listener.state(liveState({ role, canEdit: role === "edit" }));
  await settle();
  return { context, sync };
};

describe("the formatting bar and Comment", () => {
  it("shows the bar only while an editor's body has the keyboard, never for the title", async () => {
    const { context } = await openedAs("edit");
    expect(context.link.view()).toMatchObject({ keyboardBar: false, commentEnabled: true });
    context.fromPage({ type: "focus", focused: true, body: false });
    expect(context.link.view()).toMatchObject({ editing: true, keyboardBar: false });
    context.fromPage({ type: "focus", focused: true, body: true });
    expect(context.link.view()).toMatchObject({ editing: true, keyboardBar: true });
    context.fromPage({ type: "focus", focused: false, body: false });
    expect(context.link.view().keyboardBar).toBe(false);
  });

  it("never shows a commenter or a viewer the bar, and offers Comment to a commenter only", async () => {
    for (const role of ["comment", "view"] as const) {
      const { context } = await openedAs(role);
      context.fromPage({ type: "focus", focused: true, body: true });
      expect(context.link.view().config.mode).toBe(role);
      expect(context.link.view().keyboardBar).toBe(false);
      expect(context.link.view().commentEnabled).toBe(role === "comment");
    }
  });

  it("shows what the page says is on, and sends the bar's commands only while editing", async () => {
    const { context } = await openedAs("edit");
    const state = { ...context.link.view().toolbar, bold: true, canComment: true };
    context.fromPage({ type: "toolbarState", state });
    expect(context.link.view().toolbar).toEqual(state);
    context.link.command({ kind: "mark", mark: "bold" });
    context.link.command({ kind: "block", block: "heading1" });
    expect(context.posted.slice(-2)).toEqual([
      { type: "command", command: { kind: "mark", mark: "bold" } },
      { type: "command", command: { kind: "block", block: "heading1" } },
    ]);

    context.requests[0]?.listener.state(liveState({ canEdit: false }));
    const before = context.posted.length;
    context.link.command({ kind: "mark", mark: "italic" });
    expect(context.posted).toHaveLength(before);
  });

  it("asks the page for the selection on Comment, then holds and highlights it", async () => {
    const { context } = await openedAs("comment");
    context.link.requestComment();
    expect(context.posted.at(-1)).toEqual({ type: "requestComment" });
    context.fromPage({ type: "commentRequested", selection: quoted });
    expect(context.link.view().pendingComment).toEqual(quoted);
    expect(context.posted.at(-1)).toEqual({
      type: "draftComment",
      range: { from: 9, to: 16 },
    });

    context.link.clearPendingComment();
    expect(context.link.view().pendingComment).toBeNull();
    expect(context.posted.at(-1)).toEqual({ type: "draftComment", range: null });
  });

  it("forgets the comment being written when a new copy of the doc replaces the page's", async () => {
    const { context } = await openedAs("comment");
    context.fromPage({ type: "commentRequested", selection: quoted });
    expect(context.link.view().pendingComment).toEqual(quoted);
    context.requests[0]?.listener.snapshot(Uint8Array.of(1, 2), liveState({ role: "comment" }));
    expect(context.link.view().pendingComment).toBeNull();
    expect(context.posted.at(-1)?.type).toBe("snapshot");
  });

  it("cancels the comment being written when comments are no longer allowed, for good", async () => {
    const { context } = await openedAs("comment");
    const asCommenter = liveState({ role: "comment", canEdit: false });
    context.fromPage({ type: "commentRequested", selection: quoted });
    context.fromPage({ type: "commentUnavailable", reason: "code" });
    expect(context.link.view()).toMatchObject({ pendingComment: quoted });
    expect(context.link.view().commentNotice).not.toBeNull();

    context.requests[0]?.listener.state(liveState({ role: "view", canEdit: false }));
    expect(context.link.view()).toMatchObject({
      commentEnabled: false,
      pendingComment: null,
      commentNotice: null,
    });
    expect(context.posted.at(-1)).toEqual({ type: "draftComment", range: null });

    // Comments allowed again: the old draft and notice stay gone.
    const before = context.posted.length;
    context.requests[0]?.listener.state(asCommenter);
    expect(context.link.view()).toMatchObject({
      commentEnabled: true,
      pendingComment: null,
      commentNotice: null,
    });
    expect(context.posted.slice(before)).not.toContainEqual({
      type: "draftComment",
      range: { from: quoted.from, to: quoted.to },
    });
  });

  it("says calmly why Comment found nothing, until dismissed or a selection comes", async () => {
    const { context } = await openedAs("edit");
    context.fromPage({ type: "commentUnavailable", reason: "code" });
    expect(context.link.view().commentNotice).toMatch(/code/);
    context.fromPage({ type: "commentRequested", selection: quoted });
    expect(context.link.view().commentNotice).toBeNull();
    context.fromPage({ type: "commentUnavailable", reason: "empty" });
    context.link.dismissCommentNotice();
    expect(context.link.view().commentNotice).toBeNull();
  });

  it("never asks a viewer's page for a comment, nor keeps one it sends", async () => {
    const { context } = await openedAs("view");
    const before = context.posted.length;
    context.link.requestComment();
    context.fromPage({ type: "commentRequested", selection: quoted });
    context.fromPage({ type: "commentUnavailable", reason: "empty" });
    expect(context.posted).toHaveLength(before);
    expect(context.link.view()).toMatchObject({ pendingComment: null, commentNotice: null });
  });

  it("prompts for a link, sends what was typed, and prompts again with why when refused", async () => {
    const { context } = await openedAs("edit");
    context.fromPage({
      type: "toolbarState",
      state: { ...context.link.view().toolbar, canComment: true },
    });
    context.link.editLink();
    expect(context.link.view().linkPrompt).toEqual({
      title: "Add link",
      value: "",
      canRemove: false,
      problem: null,
    });
    context.link.applyLink("javascript:alert(1)");
    expect(context.link.view().linkPrompt).toBeNull();
    expect(context.posted.at(-1)).toEqual({
      type: "command",
      command: { kind: "setLink", href: "javascript:alert(1)" },
    });
    context.fromPage({ type: "linkRejected", message: "That link can’t be used." });
    expect(context.link.view().linkPrompt).toEqual({
      title: "Add link",
      value: "javascript:alert(1)",
      canRemove: false,
      problem: "That link can’t be used.",
    });
    context.link.closeLinkPrompt();
    expect(context.link.view().linkPrompt).toBeNull();

    context.fromPage({
      type: "toolbarState",
      state: { ...context.link.view().toolbar, link: "https://fernhill.example" },
    });
    context.link.editLink();
    expect(context.link.view().linkPrompt?.canRemove).toBe(true);
    context.link.removeLink();
    expect(context.posted.at(-1)).toEqual({ type: "command", command: { kind: "unsetLink" } });
  });

  it("forgets the bar's state and the comment being written when the page loads again", async () => {
    const { context } = await openedAs("edit");
    context.fromPage({ type: "focus", focused: true, body: true });
    context.fromPage({
      type: "toolbarState",
      state: { ...context.link.view().toolbar, italic: true },
    });
    context.fromPage({ type: "commentRequested", selection: quoted });
    context.fromPage({ type: "commentUnavailable", reason: "empty" });
    context.link.editLink();
    context.link.applyLink("javascript:alert(1)");
    context.link.pageEnded();
    expect(context.link.view()).toMatchObject({
      keyboardBar: false,
      pendingComment: null,
      commentNotice: null,
      toolbar: { italic: false },
    });
    // A refusal from the page that ended prompts for nothing.
    context.fromPage({ type: "linkRejected", message: "That link can’t be used." });
    expect(context.link.view().linkPrompt).toBeNull();
  });
});

/** The cursors the page was given, latest last. */
const cursorLists = (context: ReturnType<typeof setup>) =>
  context.posted.flatMap((message) => (message.type === "cursors" ? [message.cursors] : []));

describe("who else is in the doc, and their cursors", () => {
  const priya = { userId: "priyaUser02", name: "Priya" };
  const jonah = { userId: "jonahUser03", name: "Jonah" };
  const ada = { userId: viewer, name: "Ada" };
  const priyaCursor = {
    connectionId: "conn-priya",
    userId: priya.userId,
    name: priya.name,
    anchor: "AQID",
    head: "BAUG",
  };
  const jonahCursor = {
    connectionId: "conn-jonah",
    userId: jonah.userId,
    name: jonah.name,
    anchor: "BwgJ",
    head: "BwgJ",
  };

  it("shows everyone else in the room's order, never the person, and keeps the list until it changes", async () => {
    const { context } = await openedAs("edit");
    const listener = context.requests[0]!.listener;
    expect(context.link.view().others).toEqual([]);

    listener.presence({ people: [jonah, ada, priya], cursorConnections: [] });
    const shown = context.link.view().others;
    expect(shown).toEqual([jonah, priya]);

    // The same people again render nothing new.
    listener.presence({ people: [jonah, ada, priya], cursorConnections: [] });
    expect(context.link.view().others).toBe(shown);

    listener.presence({ people: [ada], cursorConnections: [] });
    expect(context.link.view().others).toEqual([]);
  });

  it("hides every face and cursor while offline, and shows them again once live (M20)", async () => {
    const { context } = await openedAs("edit");
    const listener = context.requests[0]!.listener;
    listener.presence({ people: [ada, priya], cursorConnections: [priyaCursor.connectionId] });
    listener.cursor(priyaCursor);
    expect(cursorLists(context).at(-1)).toEqual([priyaCursor]);

    listener.state(liveState({ status: "offline" }));
    expect(context.link.view()).toMatchObject({ pill: "offline", others: [] });
    expect(cursorLists(context).at(-1)).toEqual([]);

    // Nothing the room said before the connection dropped shows while offline.
    listener.presence({ people: [ada, priya], cursorConnections: [priyaCursor.connectionId] });
    listener.cursor(priyaCursor);
    expect(context.link.view().others).toEqual([]);
    expect(cursorLists(context).at(-1)).toEqual([]);

    listener.state(liveState({ status: "connecting" }));
    listener.state(liveState());
    listener.presence({ people: [ada, priya], cursorConnections: [priyaCursor.connectionId] });
    listener.cursor(priyaCursor);
    expect(context.link.view().others).toEqual([priya]);
    expect(cursorLists(context).at(-1)).toEqual([priyaCursor]);
  });

  it("gives the page each change to the others' cursors, and drops those the room forgot", async () => {
    const { context } = await openedAs("edit");
    const listener = context.requests[0]!.listener;
    listener.cursor(priyaCursor);
    listener.cursor(jonahCursor);
    expect(cursorLists(context).at(-1)).toEqual([priyaCursor, jonahCursor]);

    // The same cursor again gives the page nothing.
    const before = context.posted.length;
    listener.cursor(priyaCursor);
    expect(context.posted).toHaveLength(before);

    // Jonah's cursor left the doc.
    listener.cursor({ ...jonahCursor, anchor: null, head: null });
    expect(cursorLists(context).at(-1)).toEqual([priyaCursor]);

    // The room woke without Priya's connection's cursor.
    listener.presence({ people: [ada, priya], cursorConnections: [] });
    expect(cursorLists(context).at(-1)).toEqual([]);
  });

  it("gives a page that loaded again the others' cursors with the doc", async () => {
    const { context } = await openedAs("edit");
    const listener = context.requests[0]!.listener;
    listener.cursor(priyaCursor);
    context.link.pageEnded();
    const before = context.posted.length;
    listener.cursor(jonahCursor);
    expect(context.posted).toHaveLength(before);

    context.fromPage({ type: "ready" });
    await settle();
    const after = context.posted.slice(before).map((message) => message.type);
    expect(after).toEqual(["cursors", "snapshot"]);
    expect(cursorLists(context).at(-1)).toEqual([priyaCursor, jonahCursor]);
  });

  it("gives the page's own cursor to the sync while the person may edit or comment", async () => {
    const { context, sync } = await openedAs("comment");
    context.fromPage({ type: "cursor", anchor: "AQID", head: "BAUG" });
    context.link.receive('{"type":"cursor","anchor":"!!","head":"AQID"}');
    context.link.receive('{"type":"cursor","anchor":"AQID","head":null}');
    context.fromPage({ type: "cursor", anchor: null, head: null });
    // Cleared once: a second blur sends nothing.
    context.fromPage({ type: "cursor", anchor: null, head: null });
    expect(sync.cursorsSent).toEqual([
      ["AQID", "BAUG"],
      [null, null],
    ]);
  });

  it("clears the person's cursor when the page ends or they may only view, and never shares a viewer's", async () => {
    const { context, sync } = await openedAs("edit");
    const listener = context.requests[0]!.listener;
    context.fromPage({ type: "cursor", anchor: "AQID", head: "AQID" });
    context.link.pageEnded();
    expect(sync.cursorsSent).toEqual([
      ["AQID", "AQID"],
      [null, null],
    ]);

    context.fromPage({ type: "ready" });
    await settle();
    context.fromPage({ type: "cursor", anchor: "BAUG", head: "BAUG" });
    listener.state(liveState({ role: "view", canEdit: false }));
    expect(context.link.view().config.mode).toBe("view");
    context.fromPage({ type: "cursor", anchor: "BwgJ", head: "BwgJ" });
    expect(sync.cursorsSent).toEqual([
      ["AQID", "AQID"],
      [null, null],
      ["BAUG", "BAUG"],
      [null, null],
    ]);
  });
});

describe("comments on the doc", () => {
  const open = commentOf(firstCommentId);
  const other = commentOf(secondCommentId);

  it("loads an editor's comments and gives the page the open ones to draw", async () => {
    const { context } = await openedAs("edit");
    expect(context.commentLists).toHaveLength(1);
    await context.answerComments(open, other);
    expect(context.link.comments.view()).toMatchObject({ enabled: true, openCount: 2 });
    expect(context.commentMessages()).toEqual([
      { type: "comments", openIds: [firstCommentId, secondCommentId], activeId: null, blocks: [] },
    ]);
  });

  it("never asks for a viewer's comments, and draws none (M10)", async () => {
    const context = setup({ listed: { ...plans, role: "view" } });
    context.link.start();
    context.snapshot(Uint8Array.of(1), liveState({ role: "view", canEdit: false }));
    context.opening.resolve(fakeSync().sync);
    await settle();
    context.fromPage({ type: "ready" });
    context.detailsAnswer.resolve({ ok: true, value: viewDetails });
    await settle();
    context.commentsChanged();
    context.fromPage({ type: "commentSelected", commentId: firstCommentId });
    await settle();
    expect(context.commentLists).toEqual([]);
    expect(context.link.comments.view()).toMatchObject({ enabled: false, sheetOpen: false });
    expect(context.commentMessages()).toEqual([]);
  });

  it("shows nothing of a list asked on the phone's old role once the room says view", async () => {
    const context = setup({ listed: plans });
    await opened(context);
    expect(context.commentLists).toHaveLength(1);
    context.requests[0]?.listener.state(liveState({ role: "view", canEdit: false }));
    await context.answerComments(open);
    expect(context.link.comments.view()).toMatchObject({ enabled: false, comments: [] });
    expect(context.commentMessages()).toEqual([]);
  });

  it("keeps a comment asked for from outside while only the phone's list or cache says view (M10)", async () => {
    const context = setup({ listed: { ...plans, role: "view" } });
    context.link.start();
    await settle();
    // Before Hello arrives, the session opens from cache in `connecting` with the stale `view` role.
    context.snapshot(Uint8Array.of(1), {
      ...liveState({ role: "view", canEdit: false }),
      status: "connecting",
    });
    context.link.comments.focusComment(firstCommentId);
    // The room's Hello says the person may comment now: the comment asked for opens.
    context.requests[0]?.listener.state(liveState({ role: "comment", canEdit: false }));
    await context.answerComments(open);
    expect(context.link.comments.view()).toMatchObject({
      sheetOpen: true,
      activeCommentId: firstCommentId,
    });
  });

  it("asks nothing before the role is known, which reads as view", async () => {
    const context = setup();
    context.link.start();
    await settle();
    expect(context.commentLists).toEqual([]);
    expect(context.link.comments.view().enabled).toBe(false);
  });

  it("lets a commenter read and open comments, with no bar and no Share (M11)", async () => {
    const { context } = await openedAs("comment");
    await context.answerComments(open);
    expect(context.link.view()).toMatchObject({
      share: null,
      keyboardBar: false,
      commentEnabled: true,
    });
    context.fromPage({ type: "commentSelected", commentId: firstCommentId });
    expect(context.link.comments.view()).toMatchObject({
      sheetOpen: true,
      activeCommentId: firstCommentId,
    });
    expect(context.commentMessages().at(-1)).toEqual({
      type: "comments",
      openIds: [firstCommentId],
      activeId: firstCommentId,
      blocks: [],
    });
  });

  it("opens only a tapped comment it knows to be open", async () => {
    const { context } = await openedAs("edit");
    await context.answerComments(open);
    context.fromPage({ type: "commentSelected", commentId: secondCommentId });
    expect(context.link.comments.view().sheetOpen).toBe(false);
    // Not a comment id at all: the message is not read.
    context.link.receive('{"type":"commentSelected","commentId":"<b>"}');
    expect(context.link.comments.view().sheetOpen).toBe(false);
  });

  it("closes the sheet and clears every highlight the moment the role drops to view", async () => {
    const { context } = await openedAs("edit");
    await context.answerComments(open);
    context.fromPage({ type: "commentSelected", commentId: firstCommentId });
    context.requests[0]?.listener.state(liveState({ role: "view", canEdit: false }));
    expect(context.link.comments.view()).toMatchObject({
      enabled: false,
      sheetOpen: false,
      activeCommentId: null,
      comments: [],
    });
    expect(context.commentMessages().at(-1)).toEqual({
      type: "comments",
      openIds: [],
      activeId: null,
      blocks: [],
    });
    // A notice that comes after asks nothing for a viewer.
    context.commentsChanged();
    expect(context.commentLists).toHaveLength(1);
  });

  it("follows the room's word that the comments changed, and stops on leaving", async () => {
    const context = setup({ listed: plans });
    const stop = context.link.start();
    context.snapshot(Uint8Array.of(1));
    await settle();
    expect(context.commentLists).toHaveLength(1);
    await context.answerComments(open);
    context.commentsChanged();
    expect(context.commentLists).toHaveLength(2);
    stop();
    expect(context.commentsChangedListeners()).toBe(0);
  });

  it("reads the comments again once the doc is back online, and sends nothing offline (M20)", async () => {
    const { context } = await openedAs("edit");
    await context.answerComments(open);
    context.requests[0]?.listener.state(liveState({ status: "offline" }));
    expect(context.link.comments.view().offline).toBe(true);
    expect(await context.link.comments.setResolved(firstCommentId, true)).toMatch(/offline/);
    expect(context.commentWrites).toEqual([]);
    context.requests[0]?.listener.state(liveState());
    expect(context.commentLists).toHaveLength(2);
  });

  it("gives a page that loaded again the comments to draw, and scrolls to one shown in the doc", async () => {
    const { context } = await openedAs("edit");
    await context.answerComments(open);
    context.link.pageEnded();
    const before = context.posted.length;
    context.fromPage({ type: "ready" });
    await settle();
    expect(context.posted.slice(before)).toContainEqual({
      type: "comments",
      openIds: [firstCommentId],
      activeId: null,
      blocks: [],
    });

    context.link.comments.showInDoc(firstCommentId);
    expect(context.commentMessages().slice(-2)).toEqual([
      { type: "comments", openIds: [firstCommentId], activeId: firstCommentId, blocks: [] },
      { type: "scrollToComment", commentId: firstCommentId },
    ]);
  });

  it("scrolls to a comment asked for from outside only once the doc's first copy reached the page", async () => {
    const context = setup({ listed: plans });
    context.link.start();
    // The page is ready before the doc is read from the phone.
    context.fromPage({ type: "ready" });
    context.link.comments.focusComment(firstCommentId);
    await settle();
    // The comments load before the doc's copy.
    await context.answerComments(open);
    expect(context.link.comments.view()).toMatchObject({
      sheetOpen: true,
      activeCommentId: firstCommentId,
    });
    const shown = () =>
      context.posted.filter(
        (message) =>
          message.type === "snapshot" ||
          message.type === "comments" ||
          message.type === "scrollToComment",
      );
    expect(shown().map((message) => message.type)).toEqual(["comments"]);

    context.snapshot(Uint8Array.of(1, 2, 3));
    expect(shown().map((message) => message.type)).toEqual([
      "comments",
      "snapshot",
      "scrollToComment",
    ]);
    expect(shown().at(-1)).toEqual({ type: "scrollToComment", commentId: firstCommentId });

    // A page that loads again gets the doc and its comments, and keeps its place.
    context.opening.resolve(fakeSync().sync);
    await settle();
    context.link.pageEnded();
    context.fromPage({ type: "ready" });
    await settle();
    expect(shown().filter((message) => message.type === "scrollToComment")).toHaveLength(1);
    expect(shown().at(-1)?.type).toBe("snapshot");
  });

  it("sends the held scroll after the doc and its comments to a page not yet ready", async () => {
    const context = setup({ listed: plans });
    context.link.start();
    context.link.comments.focusComment(firstCommentId);
    await settle();
    await context.answerComments(open);
    context.snapshot(Uint8Array.of(1, 2, 3));
    expect(context.posted).toEqual([]);
    context.fromPage({ type: "ready" });
    expect(
      context.posted.filter((message) => message.type !== "config").map((message) => message.type),
    ).toEqual(["snapshot", "comments", "scrollToComment"]);
  });

  it("drops a held scroll once the person turns out to be a viewer", async () => {
    const context = setup({ listed: plans });
    context.link.start();
    context.fromPage({ type: "ready" });
    context.link.comments.focusComment(firstCommentId);
    await settle();
    await context.answerComments(open);
    context.snapshot(Uint8Array.of(1), liveState({ role: "view", canEdit: false }));
    expect(
      context.commentMessages().filter((message) => message.type === "scrollToComment"),
    ).toEqual([]);
  });

  it("ends the draft when the comment is posted, and shows it at once", async () => {
    const { context } = await openedAs("edit");
    await context.answerComments(open);
    context.fromPage({
      type: "commentRequested",
      selection: { from: 9, to: 16, text: "Freight", anchor: null },
    });
    const posting = context.link.comments.createComment({
      body: "Which carrier?",
      quote: "Freight",
      anchor: null,
      mentionedUserIds: [],
    });
    context.commentWrites[0]?.resolve({ ok: true, value: other });
    expect(await posting).toBeNull();
    context.link.clearPendingComment();
    expect(context.link.view().pendingComment).toBeNull();
    expect(context.link.comments.view().openCount).toBe(2);
    expect(context.posted).toContainEqual({ type: "draftComment", range: null });
  });
});

const copyDoc: Doc = {
  ...plans,
  id: "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  title: "Fernhill launch plan (copy)",
};

describe("what agents changed in a Space's doc", () => {
  const inSpace: Doc = { ...plans, kind: "doc", spaceId: "s-launch" };
  const other = { ...runDetail(), run: runShown({ id: otherRunId }) };
  const recent = Date.now() - 60_000;
  const fresh = (detail: DocAgentRunDetailShown): DocAgentRunDetailShown => ({
    ...detail,
    run: { ...detail.run, changedAt: new Date(recent).toISOString() },
  });
  const maya = fresh(runDetail());
  const leftOne: DocAgentRunDetailShown = { ...maya, run: { ...maya.run, undone: undoneButOne } };
  const openedWith = async (
    options: Parameters<typeof setup>[0] = {},
    sync: Parameters<typeof fakeSync>[0] = {},
  ) => {
    const context = setup({ listed: inSpace, agentRuns: [maya], ...options });
    const leave = context.link.start();
    context.snapshot(Uint8Array.of(1, 2, 3));
    context.opening.resolve(fakeSync(sync).sync);
    await settle();
    context.fromPage({ type: "ready" });
    await settle();
    const lines = () =>
      context.link.agentRuns.view().runs.map((run) => docAgentRunLine(run, viewer));
    const drawn = () =>
      context.posted.filter(({ type }) => type === "changeMarks" || type === "scrollToChange");
    return { ...context, leave, lines, drawn };
  };

  it("has a line for each run, and draws one's changes only while they are looked at", async () => {
    const { link, lines, drawn } = await openedWith();
    expect(lines()).toEqual(["Maya changed 3 things with Claude Code"]);
    expect(drawn()).toEqual([]);
    link.agentRuns.show(runId);
    await settle();
    expect(drawn()).toEqual([
      {
        type: "changeMarks",
        marks: [{ ...runMark, group: runId, by: "Claude Code", isOpen: true, canCopy: false }],
      },
    ]);
    link.agentRuns.show(null);
    await settle();
    expect(drawn().slice(1)).toEqual([{ type: "changeMarks", marks: [] }]);
  });

  it("undoes for everyone, then shows and scrolls to what stays, and copies its words", async () => {
    const { link, lines, drawn, fromPage, copied } = await openedWith({
      undoAgentRun: () => leftOne,
    });
    link.agentRuns.undo(runId);
    await settle();
    expect(lines()).toEqual(["2 changes undone. 1 kept, because Jonah edited it."]);
    link.agentRuns.show(runId);
    await settle();
    expect(drawn().map(({ type }) => type)).toEqual(["changeMarks", "scrollToChange"]);
    expect(drawn()[1]).toEqual({ type: "scrollToChange", group: runId });
    fromPage({ type: "copyText", text: "Ship on Monday." });
    expect(copied).toEqual(["Ship on Monday."]);
  });

  it("undoes only once the doc's room has the person's own last edits", async () => {
    const undone: Array<string> = [];
    const undoAgentRun = (id: string) => {
      undone.push(id);
      return leftOne;
    };
    const flushed = deferred<boolean>();
    const waiting = await openedWith({ undoAgentRun }, { flushPending: () => flushed.promise });
    waiting.link.agentRuns.undo(runId);
    await settle();
    expect(undone).toEqual([]);
    expect(waiting.link.agentRuns.view().busyRunId).toBe(runId);
    flushed.resolve(true);
    await settle();
    expect(undone).toEqual([runId]);

    const unsent = await openedWith(
      { undoAgentRun },
      { flushPending: () => Promise.resolve(false) },
    );
    unsent.link.agentRuns.undo(runId);
    await settle();
    expect(undone).toEqual([runId]);
    expect(unsent.link.agentRuns.view()).toMatchObject({
      busyRunId: null,
      problem: { runId, message: docAgentUndoWaitsWords },
    });
  });

  it("says why an Undo did not work, beside its line", async () => {
    const { link } = await openedWith();
    link.agentRuns.undo(runId);
    await settle();
    expect(link.agentRuns.view()).toMatchObject({
      busyRunId: null,
      problem: { runId, message: "No room." },
    });
  });

  it("follows the room's word and a phone back online, and stops on leaving", async () => {
    const context = await openedWith();
    context.changeAgentRuns([fresh(other), maya], "another-doc");
    await settle();
    expect(context.lines()).toHaveLength(1);
    context.changeAgentRuns([fresh(other), maya], docId);
    await settle();
    expect(context.lines()).toHaveLength(2);
    context.changeAgentRuns([], null);
    await settle();
    expect(context.lines()).toEqual([]);
    context.leave();
    expect(context.isHearingAgentRuns()).toBe(false);
  });

  it("keeps a line the person closed closed, for them alone", async () => {
    const { link, lines, closedAgentRuns } = await openedWith();
    link.agentRuns.dismiss(runId);
    expect(lines()).toEqual([]);
    expect(closedAgentRuns).toEqual([{ [runId]: maya.run.changedAt }]);
    const again = await openedWith({ closedAgentRuns: closedAgentRuns[0]! });
    expect(again.lines()).toEqual([]);
  });

  it("gives a page that loaded again the changes shown, and asks anew once the role changes", async () => {
    const context = await openedWith();
    context.link.agentRuns.show(runId);
    await settle();
    context.link.pageEnded();
    const before = context.posted.length;
    context.fromPage({ type: "ready" });
    await settle();
    expect(context.posted.slice(before).map(({ type }) => type)).toContain("changeMarks");
    const lists = context.agentRunLists();
    context.requests.at(-1)?.listener.state(liveState({ role: "view", canEdit: false }));
    await settle();
    // What was read as an editor is gone from the page with the role.
    expect(context.drawn().at(-1)).toEqual({ type: "changeMarks", marks: [] });
    expect(context.agentRunLists()).toBe(lists + 1);
    expect(context.lines()).toHaveLength(1);
  });

  it("has a line for a doc in Personal just the same, and none once the doc is gone", async () => {
    expect((await openedWith({ listed: { ...plans, spaceId: null } })).lines()).toHaveLength(1);
    const context = await openedWith();
    context.requests.at(-1)?.listener.state(liveState({ status: "access-ended" }));
    await settle();
    expect(context.lines()).toEqual([]);
    expect(context.isHearingAgentRuns()).toBe(false);
  });
});

describe("a doc that is gone for the person (M21)", () => {
  it("drops every part of the doc the moment access ends: no comments, Share, faces, history or keyboard", async () => {
    const context = setup({ listed: plans });
    await opened(context);
    context.requests[0]?.listener.presence({
      people: [{ userId: "bramUser02", name: "Bram" }],
      cursorConnections: [],
    });
    context.fromPage({ type: "focus", focused: true, body: true });
    expect(context.link.view()).toMatchObject({ history: true, editing: true });
    expect(context.link.view().others).toHaveLength(1);

    context.requests[0]?.listener.state(
      liveState({ status: "access-ended", canEdit: false, hasUnsentRescue: true, unsentCount: 2 }),
    );
    expect(context.link.view()).toMatchObject({
      gone: { why: "access-ended", canRescue: true },
      notice: null,
      share: null,
      history: false,
      pill: null,
      editing: false,
      keyboardBar: false,
      commentEnabled: false,
      others: [],
      config: { mode: "view", showComments: false },
    });
    expect(context.link.comments.view().enabled).toBe(false);
  });

  it("offers only Close for a doc deleted with nothing to save, and goes back without discarding", async () => {
    const context = setup({ listed: plans });
    const sync = await opened(context);
    context.requests[0]?.listener.state(liveState({ status: "deleted", canEdit: false }));
    expect(context.link.view().gone).toEqual({ why: "deleted", canRescue: false });

    await context.link.saveCopy();
    expect(sync.saves).toEqual([]);
    const closing = context.link.closeGone();
    void context.link.closeGone();
    await closing;
    expect(sync.discards()).toBe(0);
    expect(context.link.takeLeave()).toEqual({ kind: "back" });
    expect(context.link.takeLeave()).toBeNull();
  });

  it("saves the unsent edits as a new private doc once, and opens it in place of the gone doc", async () => {
    const context = setup({ listed: plans });
    const sync = await opened(context);
    const saved = deferred<DocsAnswer<Doc>>();
    sync.answerSaves(() => saved.promise);
    context.requests[0]?.listener.state(
      liveState({ status: "access-ended", canEdit: false, hasUnsentRescue: true, unsentCount: 1 }),
    );
    void context.link.saveCopy();
    void context.link.saveCopy();
    void context.link.closeGone();
    expect(sync.saves).toEqual(["Fernhill launch plan"]);
    expect(sync.discards()).toBe(0);
    expect(context.link.view().rescue).toEqual({ busy: "save", problem: null });

    // The rescue leaves the doc's state before the save answers: the modal keeps its buttons.
    context.requests[0]?.listener.state(liveState({ status: "access-ended", canEdit: false }));
    expect(context.link.view().gone).toEqual({ why: "access-ended", canRescue: true });

    saved.resolve({ status: "done", value: copyDoc });
    await settle();
    expect(context.link.takeLeave()).toEqual({ kind: "doc", docId: copyDoc.id, replace: true });
  });

  it("keeps the modal with why when the save fails, to try again or Close", async () => {
    const context = setup({ listed: plans });
    const sync = await opened(context);
    sync.answerSaves(() =>
      Promise.resolve({ status: "error", message: phoneDocNotices.copyTooLarge }),
    );
    context.requests[0]?.listener.state(
      liveState({ status: "access-ended", canEdit: false, hasUnsentRescue: true, unsentCount: 1 }),
    );
    await context.link.saveCopy();
    expect(context.link.view()).toMatchObject({
      gone: { canRescue: true },
      rescue: { busy: null, problem: phoneDocNotices.copyTooLarge },
    });
    expect(context.link.takeLeave()).toBeNull();

    await context.link.closeGone();
    expect(sync.discards()).toBe(1);
    expect(context.link.takeLeave()).toEqual({ kind: "back" });
  });

  it("goes nowhere when the save answers after the screen left", async () => {
    const context = setup({ listed: plans });
    const sync = await opened(context);
    const saved = deferred<DocsAnswer<Doc>>();
    sync.answerSaves(() => saved.promise);
    const stop = context.link.start();
    context.requests[0]?.listener.state(
      liveState({ status: "access-ended", canEdit: false, hasUnsentRescue: true, unsentCount: 1 }),
    );
    void context.link.saveCopy();
    stop();
    saved.resolve({ status: "done", value: copyDoc });
    await settle();
    expect(context.link.takeLeave()).toBeNull();
  });
});

/** What the top of an open doc says once its sync reports `state`. */
const noticeOf = async (state: DocSessionState) => {
  const context = setup({ listed: plans });
  await opened(context);
  context.requests[0]?.listener.state(state);
  return context.link.view().notice;
};

describe("the doc's notices (M22) and its Version history", () => {
  it("shows the red notice at the top when the doc is too large to edit, and still lets it be read", async () => {
    const context = setup({ listed: plans });
    await opened(context);
    context.requests[0]?.listener.state(
      liveState({ canEdit: false, problem: phoneDocNotices.tooLarge }),
    );
    expect(context.link.view()).toMatchObject({
      notice: { tone: "problem", text: docTooLargeNotice, rescue: false },
      gone: null,
      share: { isOwner: true },
      history: true,
      config: { mode: "comment" },
    });
  });

  it("says every other notice calmly: signed out, an edit too large, view only now, a newer format", async () => {
    expect(
      await noticeOf(liveState({ status: "offline", problem: phoneDocNotices.sessionEnded })),
    ).toEqual({
      tone: "quiet",
      text: phoneDocNotices.sessionEnded,
      rescue: false,
    });
    expect(await noticeOf(liveState({ problem: phoneDocNotices.editTooLarge }))).toEqual({
      tone: "problem",
      text: phoneDocNotices.editTooLarge,
      rescue: false,
    });
    expect(
      await noticeOf(
        liveState({
          role: "view",
          canEdit: false,
          unsentConflict: "read-only",
          unsentCount: 2,
          problem: phoneDocNotices.readOnly,
        }),
      ),
    ).toEqual({ tone: "quiet", text: phoneDocNotices.readOnly, rescue: true });
    expect(await noticeOf(liveState({ canEdit: false, unsupportedFormat: true }))).toEqual({
      tone: "quiet",
      text: docUnsupportedNotice,
      rescue: false,
    });
    expect(await noticeOf(liveState())).toBeNull();
  });

  it("saves the edits the room refuses as a copy from the notice, and opens it over the doc", async () => {
    const context = setup({ listed: plans });
    const sync = await opened(context);
    sync.answerSaves(() => Promise.resolve({ status: "done", value: copyDoc }));
    context.requests[0]?.listener.state(
      liveState({
        role: "view",
        canEdit: false,
        unsentConflict: "read-only",
        unsentCount: 1,
        problem: phoneDocNotices.readOnly,
      }),
    );
    await context.link.saveCopy();
    expect(sync.saves).toEqual(["Fernhill launch plan"]);
    expect(context.link.takeLeave()).toEqual({ kind: "doc", docId: copyDoc.id, replace: false });
  });

  it("offers Version history only to an editor online, and never asks for a commenter's or viewer's", async () => {
    const context = setup({ listed: plans });
    await opened(context);
    expect(context.link.view().history).toBe(true);
    for (const role of ["comment", "view"] as const) {
      context.requests[0]?.listener.state(liveState({ role, canEdit: false }));
      expect(context.link.view().history).toBe(false);
      context.link.history.openHistory();
    }
    context.requests[0]?.listener.state(liveState({ status: "offline" }));
    expect(context.link.view().history).toBe(false);
    context.link.history.openHistory();
    expect(context.versionLists()).toBe(0);
  });

  it("closes an open history for good when the phone goes offline or the role drops", async () => {
    const context = setup({ listed: plans });
    await opened(context);
    context.link.history.openHistory();
    await settle();
    expect(context.versionLists()).toBe(1);
    expect(context.link.history.view().open).toBe(true);

    context.requests[0]?.listener.state(liveState({ status: "offline" }));
    expect(context.link.history.view().open).toBe(false);
    context.requests[0]?.listener.state(liveState());
    expect(context.link.history.view()).toMatchObject({ allowed: true, open: false });

    context.link.history.openHistory();
    await settle();
    context.requests[0]?.listener.state(liveState({ role: "comment", canEdit: false }));
    expect(context.link.history.view().open).toBe(false);
    expect(context.versionLists()).toBe(2);
  });
});

/** What the link answered the page about its images and previews. */
const mediaAnswers = (context: ReturnType<typeof setup>) =>
  context.posted.filter(
    (message) =>
      message.type === "image" || message.type === "linkPreview" || message.type === "picture",
  );

describe("images and link previews (Paper I3, I4)", () => {
  const imageInfo = {
    blockId: "img-1",
    imageId,
    width: 64,
    height: 48,
    widthPercent: null,
    align: "center",
    caption: "Bay 4 van",
    alt: "",
    openCommentCount: 0,
  } as const;

  it("answers the page's images, previews and pictures as data: addresses and plain texts", async () => {
    const { context } = await openedAs("view");
    const url = "https://kestrel.example/fleet";
    context.mediaApi.answers.previews = () =>
      Promise.resolve({
        ok: true,
        value: { _tag: "DocLinkPreviewList", previews: [previewOf(url)] },
      });
    context.fromPage({ type: "imageRequested", imageId });
    context.fromPage({ type: "linkPreviewRequested", url });
    context.fromPage({ type: "pictureRequested", pageId, picture: "image" });
    await settle();
    // Each answers when its read is done, in no set order.
    expect(mediaAnswers(context)).toHaveLength(3);
    expect(mediaAnswers(context)).toEqual(
      expect.arrayContaining([
        { type: "image", imageId, dataUrl: imageDataUrlOf(pngBytes()) },
        { type: "linkPreview", kind: "read", url, preview: previewOf(url) },
        { type: "picture", pageId, picture: "image", dataUrl: imageDataUrlOf(pngBytes(8, 8)) },
      ]),
    );
    // Nothing the page is given holds the token or a server address.
    const sent = JSON.stringify(context.posted);
    expect(sent).not.toContain("session-secret");
    expect(sent).not.toContain("/api/workspaces");
  });

  it("resolves a pasted link only for an editor", async () => {
    const url = "https://kestrel.example/fleet";
    for (const role of ["comment", "view"] as const) {
      const { context } = await openedAs(role);
      context.fromPage({ type: "linkPreviewResolveRequested", url });
      await settle();
      expect(mediaAnswers(context)).toEqual([
        { type: "linkPreview", kind: "resolve", url, preview: null },
      ]);
      expect(context.mediaApi.calls.filter((call) => call[0] === "resolve")).toEqual([]);
    }
    const { context } = await openedAs("edit");
    context.fromPage({ type: "linkPreviewResolveRequested", url });
    await settle();
    expect(mediaAnswers(context)).toEqual([
      { type: "linkPreview", kind: "resolve", url, preview: previewOf(url) },
    ]);
  });

  it("opens the image sheet for a tapped image, for every role", async () => {
    for (const role of ["edit", "comment", "view"] as const) {
      const { context } = await openedAs(role);
      context.fromPage({ type: "imageTapped", image: imageInfo });
      expect(context.link.view().imageSheet).toEqual(imageInfo);
      context.link.closeImageSheet();
      expect(context.link.view().imageSheet).toBeNull();
    }
  });

  it("takes the keyboard down under the sheet of an image tapped while typing", async () => {
    const { context } = await openedAs("edit");
    context.fromPage({ type: "focus", focused: true, body: true });
    context.fromPage({ type: "imageTapped", image: imageInfo });
    expect(context.posted.at(-1)).toEqual({ type: "blur" });
  });

  it("uploads an editor's picked image with a quiet notice, then adds it on the page", async () => {
    const { context } = await openedAs("edit");
    const answer = deferred<Awaited<ReturnType<typeof context.mediaApi.answers.upload>>>();
    context.mediaApi.answers.upload = () => answer.promise;
    const adding = context.link.addImage(pngBytes());
    expect(context.link.view().imageNotice).toEqual({ message: "Adding image…", busy: true });
    answer.resolve({ ok: true, value: uploadedOf(imageId, docId) });
    await adding;
    expect(context.link.view().imageNotice).toBeNull();
    expect(context.posted.at(-1)).toEqual({
      type: "insertImage",
      image: { id: imageId, width: 64, height: 48 },
    });
  });

  it("says why an image did not go up, until dismissed, and adds nothing", async () => {
    const { context } = await openedAs("edit");
    context.mediaApi.answers.upload = () =>
      Promise.resolve({
        ok: false,
        error: { kind: "refused", tag: "StoragePoolFull", status: 409 },
      });
    await context.link.addImage(pngBytes());
    expect(context.link.view().imageNotice).toEqual({
      message: "This workspace's file storage is full.",
      busy: false,
    });
    expect(context.posted.some((message) => message.type === "insertImage")).toBe(false);
    context.link.dismissImageNotice();
    expect(context.link.view().imageNotice).toBeNull();
    context.link.imagePickProblem("This image is over 25 MB.");
    expect(context.link.view().imageNotice?.message).toBe("This image is over 25 MB.");
  });

  it("replaces an image in place by its block, closing the sheet", async () => {
    const { context } = await openedAs("edit");
    context.mediaApi.uploadAs(otherImageId);
    context.fromPage({ type: "imageTapped", image: imageInfo });
    await context.link.replaceImage("img-1", pngBytes());
    expect(context.link.view().imageSheet).toBeNull();
    expect(context.posted.at(-1)).toEqual({
      type: "replaceImage",
      blockId: "img-1",
      image: { id: otherImageId, width: 64, height: 48 },
    });
  });

  it("places an image that went up while the page loaded again only after the doc's copy", async () => {
    const { context, sync } = await openedAs("edit");
    const answer = deferred<Awaited<ReturnType<typeof context.mediaApi.answers.upload>>>();
    context.mediaApi.answers.upload = () => answer.promise;
    // A camera pick: iOS ends the page's process while the photo goes up.
    const adding = context.link.addImage(pngBytes());
    context.link.pageEnded();
    answer.resolve({ ok: true, value: uploadedOf(imageId, docId) });
    await adding;
    const before = context.posted.length;
    expect(context.link.view().imageNotice).toBeNull();

    context.fromPage({ type: "ready" });
    await settle();
    expect(sync.copies()).toBe(1);
    const sent = context.posted.slice(before);
    const copyAt = sent.findIndex((message) => message.type === "snapshot");
    const placedAt = sent.findIndex((message) => message.type === "insertImage");
    expect(copyAt).toBeGreaterThanOrEqual(0);
    // After the copy, so the new page has a doc to add it to.
    expect(placedAt).toBeGreaterThan(copyAt);
    expect(sent[placedAt]).toEqual({
      type: "insertImage",
      image: { id: imageId, width: 64, height: 48 },
    });
    // Placed once: a later copy of the doc already has it.
    context.snapshot(Uint8Array.of(4));
    expect(context.posted.filter((message) => message.type === "insertImage")).toHaveLength(1);
  });

  it("holds a replaced image for a page loading again, and places it after the copy too", async () => {
    const { context } = await openedAs("edit");
    context.mediaApi.uploadAs(otherImageId);
    context.link.pageEnded();
    await context.link.replaceImage("img-1", pngBytes());
    expect(context.posted.some((message) => message.type === "replaceImage")).toBe(false);
    context.fromPage({ type: "ready" });
    await settle();
    expect(context.posted.slice(-1)).toEqual([
      {
        type: "replaceImage",
        blockId: "img-1",
        image: { id: otherImageId, width: 64, height: 48 },
      },
    ]);
    expect(context.posted.at(-2)?.type).toBe("snapshot");
  });

  it("says so, and places nothing, when edit access ends before an image is placed", async () => {
    // Access ends while the image goes up.
    const { context } = await openedAs("edit");
    const answer = deferred<Awaited<ReturnType<typeof context.mediaApi.answers.upload>>>();
    context.mediaApi.answers.upload = () => answer.promise;
    const adding = context.link.addImage(pngBytes());
    context.requests[0]?.listener.state(liveState({ role: "view", canEdit: false }));
    answer.resolve({ ok: true, value: uploadedOf(imageId, docId) });
    await adding;
    expect(context.link.view().imageNotice).toEqual({
      message: docImageCopy.notPlaced,
      busy: false,
    });
    expect(context.posted.some((message) => message.type === "insertImage")).toBe(false);

    // Access ends while a finished image waits for the page to load again.
    const waiting = (await openedAs("edit")).context;
    waiting.link.pageEnded();
    await waiting.link.addImage(pngBytes());
    waiting.requests[0]?.listener.state(liveState({ role: "comment", canEdit: false }));
    expect(waiting.link.view().imageNotice?.message).toBe(docImageCopy.notPlaced);
    waiting.fromPage({ type: "ready" });
    await settle();
    expect(waiting.posted.some((message) => message.type === "insertImage")).toBe(false);
  });

  it("places nothing once the doc closed, with the image still going up or waiting", async () => {
    const context = setup({ listed: plans });
    const stop = context.link.start();
    context.snapshot(Uint8Array.of(1));
    context.opening.resolve(fakeSync().sync);
    await settle();
    context.fromPage({ type: "ready" });
    context.detailsAnswer.resolve({ ok: true, value: details });
    await settle();
    context.link.pageEnded();
    await context.link.addImage(pngBytes());
    stop();
    context.fromPage({ type: "ready" });
    context.snapshot(Uint8Array.of(2));
    await settle();
    expect(context.posted.some((message) => message.type === "insertImage")).toBe(false);
  });

  it("changes an image's caption, size and alt text, and deletes it, only for an editor", async () => {
    const { context } = await openedAs("edit");
    context.fromPage({ type: "imageTapped", image: imageInfo });
    context.link.updateImage("img-1", { caption: "Bay 5", widthPercent: 60, align: "left" });
    expect(context.link.view().imageSheet).toMatchObject({
      caption: "Bay 5",
      widthPercent: 60,
      align: "left",
    });
    context.link.deleteImage("img-1");
    expect(context.link.view().imageSheet).toBeNull();
    expect(context.posted.slice(-2)).toEqual([
      {
        type: "updateImage",
        blockId: "img-1",
        patch: { caption: "Bay 5", widthPercent: 60, align: "left" },
      },
      { type: "deleteBlock", blockId: "img-1" },
    ]);
    for (const role of ["comment", "view"] as const) {
      const other = await openedAs(role);
      const before = other.context.posted.length;
      other.context.link.updateImage("img-1", { caption: "No" });
      other.context.link.deleteImage("img-1");
      await other.context.link.addImage(pngBytes());
      expect(other.context.posted.slice(before)).toEqual([]);
      expect(other.context.mediaApi.calls.filter((call) => call[0] === "upload")).toEqual([]);
    }
  });

  it("comments on a whole image, ringing it on the page, and never for a viewer", async () => {
    const { context } = await openedAs("comment");
    context.fromPage({ type: "imageTapped", image: imageInfo });
    context.link.commentOnImage(imageInfo, "Bay 4 van");
    expect(context.link.view()).toMatchObject({
      imageSheet: null,
      pendingComment: null,
      pendingBlockComment: { blockId: "img-1", quote: "Bay 4 van" },
    });
    expect(context.posted.at(-1)).toEqual({ type: "draftBlockComment", blockId: "img-1" });
    context.link.clearPendingComment();
    expect(context.link.view().pendingBlockComment).toBeNull();
    expect(context.posted.at(-1)).toEqual({ type: "draftBlockComment", blockId: null });

    // The page's own request for a block comment goes the same way.
    context.fromPage({ type: "blockCommentRequested", blockId: "img-1", quote: "" });
    expect(context.link.view().pendingBlockComment).toEqual({ blockId: "img-1", quote: "" });
    // The role drops to view: the draft and its ring go.
    context.requests[0]?.listener.state(liveState({ role: "view", canEdit: false }));
    expect(context.link.view().pendingBlockComment).toBeNull();
    expect(context.posted.at(-1)).toEqual({ type: "draftBlockComment", blockId: null });

    const viewing = await openedAs("view");
    viewing.context.link.commentOnImage(imageInfo, "Bay 4 van");
    viewing.context.fromPage({ type: "blockCommentRequested", blockId: "img-1", quote: "" });
    expect(viewing.context.link.view().pendingBlockComment).toBeNull();
    expect(viewing.context.posted.some((message) => message.type === "draftBlockComment")).toBe(
      false,
    );
  });

  it("gives the page the open comments on images by block, and scrolls to the image of one", async () => {
    const { context } = await openedAs("edit");
    await context.answerComments(commentOf(firstCommentId, { targetBlockId: "img-1", quote: "" }));
    expect(context.commentMessages().at(-1)).toEqual({
      type: "comments",
      openIds: [firstCommentId],
      activeId: null,
      blocks: [{ blockId: "img-1", commentIds: [firstCommentId] }],
    });
    context.link.comments.showInDoc(firstCommentId);
    expect(context.posted.at(-1)).toEqual({ type: "scrollToComment", commentId: firstCommentId });
  });

  it("drops media answers that come after the screen left", async () => {
    const context = setup({ listed: plans });
    const answer = deferred<Awaited<ReturnType<typeof context.mediaApi.answers.image>>>();
    context.mediaApi.answers.image = () => answer.promise;
    const stop = context.link.start();
    context.fromPage({ type: "ready" });
    context.fromPage({ type: "imageRequested", imageId });
    stop();
    answer.resolve({ ok: true, value: pngBytes() });
    await settle();
    expect(context.posted.some((message) => message.type === "image")).toBe(false);
  });
});
