import { describe, expect, it } from "vitest";
import {
  encodeMessage,
  type EditorToNativeMessage,
  type NativeToEditorMessage,
  readNativeToEditor,
} from "../src/lib/docEditorBridge.ts";
import {
  docHistoryCopy,
  versionDetailLine,
  versionNowLine,
  versionPreviewConfig,
  versionProblemOf,
  versionTimeLabel,
} from "../src/lib/docHistoryModel.ts";
import type { Doc, DocVersionDetail, DocVersionList, DocVersionSummary } from "../src/lib/wire.ts";
import {
  createDocHistoryController,
  createVersionPageLink,
  type DocHistoryServices,
} from "../src/state/docHistoryController.ts";
import type { DocCommentResult } from "../src/state/docServices.ts";
import { createDocMedia } from "../src/state/docMedia.ts";
import { imageDataUrlOf } from "../src/lib/docMediaModel.ts";
import { fakeDocImageFiles, fakeDocMediaApi, imageId, pngBytes } from "./docMediaFakes.ts";
import { acmeWorkspace, settle } from "./fakes.ts";

const docId = "2f6c1d5e-8a3b-4c7d-9e0f-1a2b3c4d5e6f";
const newDocId = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

const versionOf = (number: number, createdAt: string, title = "January board update") =>
  ({
    _tag: "DocVersionSummary",
    id: `0b6c1d5e-8a3b-4c7d-9e0f-1a2b3c4d5e${String(number).padStart(2, "0")}`,
    docId,
    versionNumber: number,
    title,
    formatVersion: 1,
    createdAt,
  }) satisfies DocVersionSummary;

const newest = versionOf(3, "2026-12-12T09:12:00.000Z");
const older = versionOf(2, "2026-12-11T17:40:00.000Z", "Board update draft");

const detailOf = (version: DocVersionSummary, formatVersion = 1): DocVersionDetail => ({
  ...version,
  _tag: "DocVersionDetail",
  formatVersion,
  snapshot: "AQID",
});

const copied: Doc = {
  _tag: "Doc",
  kind: "doc",
  spaceId: null,
  id: newDocId,
  title: "January board update",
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

const noop = () => undefined;

const deferred = <A>() => {
  let resolve: (value: A) => void = noop;
  const promise = new Promise<A>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
};

/** Version routes whose answers the test gives when it chooses. */
const fakeServices = () => {
  const lists: Array<ReturnType<typeof deferred<DocCommentResult<DocVersionList>>>> = [];
  const reads: Array<{
    readonly versionId: string;
    readonly answer: ReturnType<typeof deferred<DocCommentResult<DocVersionDetail>>>;
  }> = [];
  const copies: Array<{
    readonly versionId: string;
    readonly answer: ReturnType<typeof deferred<DocCommentResult<Doc>>>;
  }> = [];
  const services: DocHistoryServices = {
    listDocVersions: () => {
      const answer = deferred<DocCommentResult<DocVersionList>>();
      lists.push(answer);
      return answer.promise;
    },
    getDocVersion: (_docId, versionId) => {
      const answer = deferred<DocCommentResult<DocVersionDetail>>();
      reads.push({ versionId, answer });
      return answer.promise;
    },
    copyDocVersion: (_docId, versionId) => {
      const answer = deferred<DocCommentResult<Doc>>();
      copies.push({ versionId, answer });
      return answer.promise;
    },
  };
  return {
    services,
    lists,
    reads,
    copies,
    answerList: async (...versions: ReadonlyArray<DocVersionSummary>) => {
      lists.at(-1)?.resolve({ ok: true, value: { _tag: "DocVersionList", versions } });
      await settle();
    },
  };
};

const setup = () => {
  const fake = fakeServices();
  const history = createDocHistoryController({ docId, services: fake.services });
  history.start();
  return { ...fake, history };
};

/** An editor's history open on its list, `newest` and `older` loaded. */
const openOnList = async () => {
  const context = setup();
  context.history.setAllowed(true);
  context.history.openHistory();
  await context.answerList(newest, older);
  return context;
};

/** An editor's history showing `newest`, read. */
const openOnPreview = async () => {
  const context = await openOnList();
  context.history.select(newest);
  context.reads[0]?.answer.resolve({ ok: true, value: detailOf(newest) });
  await settle();
  return context;
};

describe("the Version history model", () => {
  it("says when each version was kept: today, yesterday, a date, the year when not this one's", () => {
    const now = new Date(2026, 11, 12, 15, 0).getTime();
    expect(versionTimeLabel(new Date(2026, 11, 12, 9, 12).toISOString(), now)).toBe(
      "Today, 9:12 AM",
    );
    expect(versionTimeLabel(new Date(2026, 11, 11, 17, 40).toISOString(), now)).toBe(
      "Yesterday, 5:40 PM",
    );
    expect(versionTimeLabel(new Date(2026, 11, 9, 14, 3).toISOString(), now)).toBe(
      "9 Dec, 2:03 PM",
    );
    expect(versionTimeLabel(new Date(2025, 10, 28, 0, 5).toISOString(), now)).toBe(
      "28 Nov 2025, 12:05 AM",
    );
    expect(versionTimeLabel("not a time", now)).toBe("Saved");
  });

  it("names each version by its number, and its old title only when it differs", () => {
    expect(versionDetailLine(newest, "January board update")).toBe("Version 3");
    expect(versionDetailLine(older, "January board update")).toBe("Version 2 · Board update draft");
    expect(versionDetailLine({ versionNumber: 1, title: " " }, "January")).toBe(
      "Version 1 · Untitled",
    );
    expect(versionNowLine(["Priya Raman", "Jonah Park"])).toBe("Priya Raman, Jonah Park");
    expect(versionNowLine([])).toBe("");
  });

  it("shows a version read only, with no comments, and says Read only after where it lives (M18)", () => {
    expect(versionPreviewConfig({ title: "Plan", place: "# launch", theme: "dark" })).toEqual({
      mode: "view",
      showComments: false,
      theme: "dark",
      placeholder: "",
      title: "Plan",
      meta: "# launch · Read only",
    });
    expect(versionPreviewConfig({ title: "Plan", place: "", theme: "light" }).meta).toBe(
      "Read only",
    );
  });

  it("refuses a version saved in a newer format than this app knows", () => {
    expect(versionProblemOf({ formatVersion: 1 })).toBeNull();
    expect(versionProblemOf({ formatVersion: 99 })).toBe(docHistoryCopy.tooNew);
  });
});

describe("a doc's Version history", () => {
  it("asks nothing of the server until an editor opens it, then loads the list newest first", async () => {
    const context = setup();
    context.history.openHistory();
    expect(context.lists).toHaveLength(0);
    expect(context.history.view().open).toBe(false);

    context.history.setAllowed(true);
    expect(context.lists).toHaveLength(0);
    context.history.openHistory();
    expect(context.history.view()).toMatchObject({ open: true, list: { status: "loading" } });
    await context.answerList(newest, older);
    expect(context.history.view().list).toEqual({
      status: "ready",
      versions: [newest, older],
      problem: null,
    });
  });

  it("says why the list could not load, and reads it again on Try again", async () => {
    const context = setup();
    context.history.setAllowed(true);
    context.history.openHistory();
    context.lists[0]?.resolve({ ok: false, problem: "You're offline." });
    await settle();
    expect(context.history.view().list).toMatchObject({
      status: "error",
      problem: "You're offline.",
    });
    context.history.reload();
    await context.answerList();
    expect(context.history.view().list).toMatchObject({ status: "ready", versions: [] });
  });

  it("drops a list that answers after the history closed", async () => {
    const context = setup();
    context.history.setAllowed(true);
    context.history.openHistory();
    context.history.closeHistory();
    await context.answerList(newest);
    expect(context.history.view()).toMatchObject({ open: false, list: { status: "idle" } });
  });

  it("reads a picked version for its preview, and shows only the last one picked", async () => {
    const context = await openOnList();
    context.history.select(older);
    context.history.select(newest);
    expect(context.history.view().preview).toEqual({ status: "loading", version: newest });
    context.reads[1]?.answer.resolve({ ok: true, value: detailOf(newest) });
    await settle();
    context.reads[0]?.answer.resolve({ ok: true, value: detailOf(older) });
    await settle();
    expect(context.history.view().preview).toEqual({
      status: "ready",
      version: newest,
      snapshot: "AQID",
    });
  });

  it("says why a version can't be shown: refused, a newer format, or a page that could not draw it", async () => {
    const context = await openOnList();
    context.history.select(newest);
    context.reads[0]?.answer.resolve({ ok: false, problem: "That version isn't there any more." });
    await settle();
    expect(context.history.view().preview).toMatchObject({
      status: "error",
      problem: "That version isn't there any more.",
    });

    context.history.select(older);
    context.reads[1]?.answer.resolve({ ok: true, value: detailOf(older, 99) });
    await settle();
    expect(context.history.view().preview).toMatchObject({
      status: "error",
      problem: docHistoryCopy.tooNew,
    });

    context.history.select(newest);
    context.reads[2]?.answer.resolve({ ok: true, value: detailOf(newest) });
    await settle();
    context.history.previewFailed();
    expect(context.history.view().preview).toMatchObject({
      status: "error",
      problem: docHistoryCopy.unreadable,
    });
  });

  it("goes back to the list from a preview, dropping a read still out", async () => {
    const context = await openOnList();
    context.history.select(newest);
    context.history.closePreview();
    context.reads[0]?.answer.resolve({ ok: true, value: detailOf(newest) });
    await settle();
    expect(context.history.view()).toMatchObject({ open: true, preview: null });
  });

  it("opens a version as a new doc once, closes the history, and names the new doc once", async () => {
    const context = await openOnPreview();
    void context.history.openAsNewDoc();
    void context.history.openAsNewDoc();
    expect(context.copies).toHaveLength(1);
    expect(context.copies[0]?.versionId).toBe(newest.id);
    expect(context.history.view().copying).toBe(true);
    context.copies[0]?.answer.resolve({ ok: true, value: copied });
    await settle();
    expect(context.history.view()).toMatchObject({
      open: false,
      preview: null,
      copying: false,
      openedDoc: copied,
    });
    expect(context.history.takeOpenedDoc()).toEqual(copied);
    expect(context.history.takeOpenedDoc()).toBeNull();
  });

  it("stays on the version while it is being opened as a new doc", async () => {
    const context = await openOnPreview();
    void context.history.openAsNewDoc();
    context.history.closePreview();
    expect(context.history.view()).toMatchObject({ copying: true, preview: { status: "ready" } });
    context.copies[0]?.answer.resolve({ ok: true, value: copied });
    await settle();
    expect(context.history.view().openedDoc).toEqual(copied);
  });

  it("keeps the preview open with why when opening it as a new doc fails", async () => {
    const context = await openOnPreview();
    void context.history.openAsNewDoc();
    context.copies[0]?.answer.resolve({ ok: false, problem: "You're offline." });
    await settle();
    expect(context.history.view()).toMatchObject({
      open: true,
      copying: false,
      copyProblem: "You're offline.",
      preview: { status: "ready" },
      openedDoc: null,
    });
  });

  it("offers nothing to open before the version is read", async () => {
    const context = await openOnList();
    context.history.select(newest);
    await context.history.openAsNewDoc();
    expect(context.copies).toHaveLength(0);
  });

  it("closes for good the moment it is no longer allowed, dropping answers still out", async () => {
    const context = await openOnPreview();
    void context.history.openAsNewDoc();
    // The role drops below edit, or the phone goes offline.
    context.history.setAllowed(false);
    expect(context.history.view()).toMatchObject({
      allowed: false,
      open: false,
      preview: null,
      copying: false,
    });
    context.copies[0]?.answer.resolve({ ok: true, value: copied });
    await settle();
    expect(context.history.view().openedDoc).toBeNull();

    // Allowed again: nothing opens by itself.
    context.history.setAllowed(true);
    expect(context.history.view()).toMatchObject({ allowed: true, open: false });
    expect(context.lists).toHaveLength(1);
  });

  it("asks nothing and keeps no answer once the screen left", async () => {
    const context = await openOnPreview();
    const made = context.history.openAsNewDoc();
    context.history.stop();
    context.copies[0]?.answer.resolve({ ok: true, value: copied });
    await settle();
    expect(context.history.view().openedDoc).toBeNull();
    // The server made it all the same: the docs list reads it in.
    expect(await made).toEqual(copied);
    context.history.openHistory();
    expect(context.lists).toHaveLength(1);
  });
});

const pageSetup = () => {
  const posted: Array<NativeToEditorMessage> = [];
  const links: Array<string> = [];
  let errors = 0;
  const page = createVersionPageLink({
    post: (text) => {
      const message = readNativeToEditor(text);
      if (message === undefined) throw new Error(`Not a message: ${text}`);
      posted.push(message);
    },
    openLink: (href) => links.push(href),
    onError: () => {
      errors += 1;
    },
  });
  const fromPage = (message: EditorToNativeMessage) => page.receive(encodeMessage(message));
  return { page, posted, links, fromPage, errors: () => errors };
};

describe("a version's page", () => {
  const config = versionPreviewConfig({ title: "Plan", place: "Private", theme: "light" });

  it("gives the page the version once it is ready, read only", () => {
    const context = pageSetup();
    context.page.show("AQID", config);
    expect(context.posted).toEqual([]);
    context.fromPage({ type: "ready" });
    expect(context.posted).toEqual([{ type: "snapshot", update: "AQID", config }]);
  });

  it("takes nothing back from the page but links and errors: no edit, rename or cursor goes anywhere", () => {
    const context = pageSetup();
    context.page.show("AQID", config);
    context.fromPage({ type: "ready" });
    context.fromPage({ type: "update", update: "AQID" });
    context.fromPage({ type: "rename", title: "Changed" });
    context.fromPage({ type: "cursor", anchor: null, head: null });
    context.fromPage({ type: "openLink", href: "https://zeke.so" });
    context.fromPage({ type: "error", reason: "snapshot" });
    expect(context.posted).toHaveLength(1);
    expect(context.links).toEqual(["https://zeke.so"]);
    expect(context.errors()).toBe(1);
  });

  it("gives a page that loaded again the version, and a new look as a config", () => {
    const context = pageSetup();
    context.page.show("AQID", config);
    context.fromPage({ type: "ready" });
    const dark = { ...config, theme: "dark" as const };
    context.page.setConfig(dark);
    expect(context.posted.at(-1)).toEqual({ type: "config", config: dark });
    context.page.pageEnded();
    context.fromPage({ type: "ready" });
    expect(context.posted.at(-1)).toEqual({ type: "snapshot", update: "AQID", config: dark });
  });
});

describe("a version's images and link previews", () => {
  it("draws the doc's images and previews, and never has the server read a pasted link", async () => {
    const api = fakeDocMediaApi();
    const media = createDocMedia({
      api: api.api,
      files: fakeDocImageFiles().files,
      binding: () => ({ accountId: "ada", workspaceId: acmeWorkspace.id, token: "session-secret" }),
      onSessionEnded: () => undefined,
    });
    const posted: Array<NativeToEditorMessage> = [];
    const page = createVersionPageLink({
      post: (text) => {
        const message = readNativeToEditor(text);
        if (message !== undefined) posted.push(message);
      },
      openLink: () => undefined,
      onError: () => undefined,
      media: { docId, services: media },
    });
    page.start();
    page.receive(encodeMessage({ type: "ready" }));
    page.receive(encodeMessage({ type: "imageRequested", imageId }));
    page.receive(
      encodeMessage({ type: "linkPreviewResolveRequested", url: "https://kestrel.example" }),
    );
    await settle();
    expect(posted).toEqual(
      expect.arrayContaining([
        { type: "image", imageId, dataUrl: imageDataUrlOf(pngBytes()) },
        { type: "linkPreview", kind: "resolve", url: "https://kestrel.example", preview: null },
      ]),
    );
    expect(api.calls.map((call) => call[0])).toEqual(["image"]);
    // Closed: answers still out go nowhere.
    page.stop();
    page.receive(
      encodeMessage({ type: "imageRequested", imageId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d" }),
    );
    const before = posted.length;
    await settle();
    expect(posted).toHaveLength(before);
  });
});
