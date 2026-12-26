import {
  CreateSpaceDocRequest,
  CreateSpaceRequest,
  docSpaceFolderPath,
  SetDocSpaceFolderRequest,
  SpaceDeleted as SharedSpaceDeleted,
  SpaceDetails as SharedSpaceDetails,
  SpaceDocList as SharedSpaceDocList,
  SpaceFolder as SharedSpaceFolder,
  SpaceFolderDeleted as SharedSpaceFolderDeleted,
  SpaceFolderNameRequest,
  spaceFolderPath,
  spaceFoldersPath,
  SpaceLeft as SharedSpaceLeft,
  SpaceList as SharedSpaceList,
  SpaceSummary as SharedSpaceSummary,
  spaceDocsPath,
  workspaceSpacesPath,
} from "@zeke/shared";
import type { DocKind } from "@zeke/shared/docRules";
import { Option, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { type ApiResult, createApiClient } from "../src/lib/apiClient.ts";
import { spaceFailureSentence } from "../src/lib/failureCopy.ts";
import { openCacheDb } from "../src/lib/cacheDb.ts";
import { mobileDocLiveSocketUrl, withDocKindsOnDocRoutes } from "../src/lib/docKindsRoutes.ts";
import { conversationDocsOf, recentDocsOf, spaceDocsOf } from "../src/lib/docsListModel.ts";
import type { LiveNotice } from "../src/lib/liveNotices.ts";
import { docActionsOf, moveTargetsOf, spaceForActions } from "../src/lib/spacesModel.ts";
import type { LiveStatus } from "../src/lib/liveRoom.ts";
import {
  type Doc,
  type DocDetails,
  docOfDetails,
  type DocList,
  readDoc,
  readSpaceDeleted,
  readSpaceDetails,
  readSpaceDocList,
  readSpaceFolder,
  readSpaceFolderDeleted,
  readSpaceLeft,
  readSpaceList,
  readSpaceSummary,
  type SpaceDeleted,
  type SpaceDetails,
  type SpaceDocList,
  type SpaceFolder,
  type SpaceFolderDeleted,
  type SpaceLeft,
  type SpaceList,
  type SpaceSummary,
} from "../src/lib/wire.ts";
import {
  createDocsListController,
  type DocsListServices,
} from "../src/state/docsListController.ts";
import { createSpacesController, type SpacesServices } from "../src/state/spacesController.ts";
import type { WorkspaceBinding, WorkspaceParticipant } from "../src/state/workspaceController.ts";
import { docIdOf, docOf, editedAt, folderIdOf } from "./docsSamples.ts";
import { acmeWorkspace, ada, bram, fakeFetch, json, nodeSqliteDriver, settle } from "./fakes.ts";

const spaceId = "6a1f8a52-1c0b-4f7e-8a51-0d2e3c4b5a61";
const otherSpaceId = "6a1f8a52-1c0b-4f7e-8a51-0d2e3c4b5a62";

const summaryOf = (id: string, name: string, change: Partial<SpaceSummary> = {}): SpaceSummary => ({
  _tag: "SpaceSummary",
  id,
  name,
  description: null,
  createdBy: ada.id,
  role: "edit",
  canDelete: true,
  memberCount: 3,
  createdAt: editedAt(30),
  updatedAt: editedAt(10),
  ...change,
});

const folderOf = (n: number, name: string): SpaceFolder => ({
  _tag: "SpaceFolder",
  id: folderIdOf(n),
  name,
  position: null,
  createdAt: editedAt(n),
  updatedAt: editedAt(n),
});

const detailsOf = (summary: SpaceSummary): SpaceDetails => ({
  ...summary,
  _tag: "SpaceDetails",
  members: [
    { userId: ada.id, name: ada.name, image: null, role: "edit" },
    { userId: bram.id, name: bram.name, image: "https://work.zeke.so/a.png", role: "view" },
  ],
});

const detailsOfDoc = (doc: Doc): DocDetails => ({
  ...doc,
  _tag: "DocDetails",
  ownerImage: null,
  entries: [],
  publicLink: null,
});

const namesOf = (spaces: ReadonlyArray<SpaceSummary> | undefined) =>
  spaces?.map(({ name }) => name);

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
const unexpected = () => Promise.reject(new Error("Not asked in this test."));

const sharedDecodes = (schema: Schema.Decoder<unknown>, encoded: unknown) =>
  Option.isSome(Schema.decodeUnknownOption(schema)(encoded));

describe("Space wire contracts", () => {
  const summary = summaryOf(spaceId, "Launch", { description: "Everything for the launch" });
  const details = detailsOf(summary);
  const arranged = { ...summary, position: "a1", folders: [folderOf(1, "Research")] };
  const deck = docOf(1, { kind: "slides", spaceId, isShared: true });

  it("has types every Spaces answer fits, both ways", () => {
    expectTypeOf<typeof SharedSpaceSummary.Encoded>().toExtend<SpaceSummary>();
    expectTypeOf<SpaceSummary>().toExtend<typeof SharedSpaceSummary.Encoded>();
    expectTypeOf<typeof SharedSpaceDetails.Encoded>().toExtend<SpaceDetails>();
    expectTypeOf<SpaceDetails>().toExtend<typeof SharedSpaceDetails.Encoded>();
    expectTypeOf<typeof SharedSpaceList.Encoded>().toExtend<SpaceList>();
    expectTypeOf<SpaceList>().toExtend<typeof SharedSpaceList.Encoded>();
    expectTypeOf<SpaceDocList>().toExtend<typeof SharedSpaceDocList.Encoded>();
    expectTypeOf<
      Omit<(typeof SharedSpaceDocList.Encoded)["docs"][number], "kind" | "spaceId"> & {
        kind: DocKind;
        spaceId: string | null;
      }
    >().toExtend<SpaceDocList["docs"][number]>();
    expectTypeOf<typeof SharedSpaceDeleted.Encoded>().toExtend<SpaceDeleted>();
    expectTypeOf<SpaceDeleted>().toExtend<typeof SharedSpaceDeleted.Encoded>();
    expectTypeOf<typeof SharedSpaceFolder.Encoded>().toExtend<SpaceFolder>();
    expectTypeOf<SpaceFolder>().toExtend<typeof SharedSpaceFolder.Encoded>();
    expectTypeOf<typeof SharedSpaceFolderDeleted.Encoded>().toExtend<SpaceFolderDeleted>();
    expectTypeOf<SpaceFolderDeleted>().toExtend<typeof SharedSpaceFolderDeleted.Encoded>();
    expectTypeOf<typeof SharedSpaceLeft.Encoded>().toExtend<SpaceLeft>();
    expectTypeOf<SpaceLeft>().toExtend<typeof SharedSpaceLeft.Encoded>();
  });

  it("reads what the shared Schemas accept, as they encode it", () => {
    const cases: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      // From a server before the order and Space folders, then from one with them.
      [SharedSpaceSummary, summary, readSpaceSummary],
      [SharedSpaceSummary, arranged, readSpaceSummary],
      [SharedSpaceSummary, { ...arranged, position: null, folders: [] }, readSpaceSummary],
      [SharedSpaceDetails, details, readSpaceDetails],
      [SharedSpaceDetails, detailsOf(arranged), readSpaceDetails],
      [SharedSpaceFolder, folderOf(1, "Research"), readSpaceFolder],
      [
        SharedSpaceFolderDeleted,
        { _tag: "SpaceFolderDeleted", id: folderIdOf(1) },
        readSpaceFolderDeleted,
      ],
      [SharedSpaceList, { _tag: "SpaceList", spaces: [summary] }, readSpaceList],
      [SharedSpaceList, { _tag: "SpaceList", spaces: [] }, readSpaceList],
      [SharedSpaceDocList, { _tag: "SpaceDocList", docs: [deck] }, readSpaceDocList],
      [SharedSpaceDeleted, { _tag: "SpaceDeleted", id: spaceId }, readSpaceDeleted],
      [SharedSpaceLeft, { _tag: "SpaceLeft", id: spaceId }, readSpaceLeft],
    ];
    for (const [schema, sample, read] of cases) {
      expect({ shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        shared: true,
        app: sample,
      });
    }
  });

  it("refuses what the shared Schemas refuse", () => {
    const cases: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [SharedSpaceSummary, { ...summary, role: "owner" }, readSpaceSummary],
      [SharedSpaceSummary, { ...summary, memberCount: 1.5 }, readSpaceSummary],
      [SharedSpaceSummary, { ...summary, canDelete: "yes" }, readSpaceSummary],
      [SharedSpaceSummary, { ...summary, position: 1 }, readSpaceSummary],
      [SharedSpaceSummary, { ...summary, folders: [{ id: "f1" }] }, readSpaceSummary],
      [SharedSpaceFolder, { ...folderOf(1, "Research"), position: undefined }, readSpaceFolder],
      [SharedSpaceDetails, { ...details, members: [{ userId: ada.id }] }, readSpaceDetails],
      [SharedSpaceList, { _tag: "SpaceList", spaces: [{ ...summary, name: 7 }] }, readSpaceList],
      [
        SharedSpaceDocList,
        { _tag: "SpaceDocList", docs: [{ ...deck, kind: "video" }] },
        readSpaceDocList,
      ],
    ];
    for (const [schema, sample, read] of cases) {
      expect({ shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        shared: false,
        app: undefined,
      });
    }
  });

  it("reads a doc from a server or a cache from before kinds as a prose doc outside any Space", () => {
    const { kind: _kind, spaceId: _spaceId, ...older } = docOf(2);
    expect(readDoc(older)).toEqual(docOf(2));
    expect(readDoc(deck)).toEqual(deck);
  });
});

describe("a doc from its details", () => {
  it("is the doc a list has, with its folder and its place in the order", () => {
    const doc = docOf(1, { spaceId, isShared: true, spaceFolderId: folderIdOf(1), position: "a1" });
    expect(docOfDetails(detailsOfDoc(doc))).toEqual(doc);
    // An older server says neither, and nothing is made up.
    expect(docOfDetails(detailsOfDoc(docOf(2)))).toEqual(docOf(2));
  });
});

describe("the routes of a Space's folders", () => {
  it("sends what the shared request Schemas accept, where the server answers it", async () => {
    const sent: Array<{ readonly route: string; readonly body: unknown }> = [];
    const { fetch } = fakeFetch((request) => {
      sent.push({
        route: `${request.method} ${request.url.slice("https://work.zeke.so".length)}`,
        body: request.body === undefined ? undefined : JSON.parse(request.body),
      });
      return json(500, {});
    });
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      getRetries: 0,
    });
    const [folderId, docId] = [folderIdOf(1), docIdOf(1)];
    await api.createSpaceFolder("t", "w 1", spaceId, "Research");
    await api.renameSpaceFolder("t", "w 1", spaceId, folderId, "Notes");
    await api.deleteSpaceFolder("t", "w 1", spaceId, folderId);
    await api.setDocSpaceFolder("t", "w 1", docId, null, spaceId);
    await api.createSpaceDoc("t", "w 1", spaceId, { folderId });
    await api.createSpace("t", "w 1", {
      name: "Team",
      members: { userIds: [bram.id], role: "view" },
    });
    expect(sent.map(({ route }) => route)).toEqual([
      `POST ${spaceFoldersPath("w 1", spaceId)}`,
      `PATCH ${spaceFolderPath("w 1", spaceId, folderId)}`,
      `DELETE ${spaceFolderPath("w 1", spaceId, folderId)}`,
      `PUT ${withDocKindsOnDocRoutes(docSpaceFolderPath("w 1", docId))}`,
      `POST ${withDocKindsOnDocRoutes(spaceDocsPath("w 1", spaceId))}`,
      `POST ${workspaceSpacesPath("w 1")}`,
    ]);
    const schemas = [
      SpaceFolderNameRequest,
      SpaceFolderNameRequest,
      undefined,
      SetDocSpaceFolderRequest,
      CreateSpaceDocRequest,
      CreateSpaceRequest,
    ];
    for (const [index, schema] of schemas.entries()) {
      const body = sent[index]?.body;
      expect({ index, accepted: schema === undefined || sharedDecodes(schema, body) }).toEqual({
        index,
        accepted: true,
      });
    }
    expect(sent[3]?.body).toEqual({ folderId: null, spaceId });
  });

  it("reads that a document is in another Space by now, and says it as the desktop does", async () => {
    const { fetch } = fakeFetch(() => json(409, { _tag: "DocPlaceChanged", message: "No." }));
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      getRetries: 0,
    });
    const answer = await api.setDocSpaceFolder("t", "w1", docIdOf(1), null, spaceId);
    expect(answer).toEqual({
      ok: false,
      error: { kind: "refused", tag: "DocPlaceChanged", status: 409 },
    });
    expect(answer.ok ? "" : spaceFailureSentence(answer.error)).toBe(
      "The list changed in the meantime. Try again.",
    );
  });
});

describe("doc kinds on the phone's doc routes", () => {
  const workspace = "/api/workspaces/w1";

  it("asks every route that lists, searches or opens docs for every kind it opens, and registers pushes for them", () => {
    for (const path of [
      `${workspace}/docs`,
      `${workspace}/docs/d1`,
      `${workspace}/docs/d1/live/check`,
      `${workspace}/docs/d1/images/i1`,
      `${workspace}/spaces/s1/docs`,
      `${workspace}/search?q=plan&tab=docs`,
      `${workspace}/inbox?filter=mentions`,
      `${workspace}/inbox/mark-all-read`,
      "/api/push/devices",
    ]) {
      expect(withDocKindsOnDocRoutes(path)).toBe(
        `${path}${path.includes("?") ? "&" : "?"}kinds=doc,slides,sheets,whiteboard`,
      );
    }
  });

  it("leaves every other route alone, and never names kinds twice", () => {
    for (const path of [
      `${workspace}/spaces`,
      `${workspace}/spaces/s1`,
      `${workspace}/spaces/s1/members`,
      `${workspace}/doc-folders`,
      `${workspace}/inbox/read`,
      `${workspace}/channels`,
      `${workspace}/docs?kinds=doc`,
    ]) {
      expect(withDocKindsOnDocRoutes(path)).toBe(path);
    }
  });

  it("asks a doc's live socket for the kinds too", () => {
    expect(mobileDocLiveSocketUrl("https://work.zeke.so", "w1", "d1")).toBe(
      "wss://work.zeke.so/api/workspaces/w1/docs/d1/live?kinds=doc,slides,sheets,whiteboard",
    );
  });
});

describe("the Spaces hub's lists", () => {
  const prose = docOf(1);
  const deck = docOf(2, { kind: "slides", spaceId, isShared: true });
  const sheet = docOf(3, { kind: "sheets", spaceId, isShared: true });
  const ownDeck = docOf(4, { kind: "slides" });
  const otherSpaceDoc = docOf(5, { spaceId: otherSpaceId, isShared: true });
  const docs: ReadonlyArray<Doc> = [prose, deck, sheet, ownDeck, otherSpaceDoc];

  it("lists Recent newest first, of the kind the pills keep", () => {
    expect(recentDocsOf(docs, "all").map(({ id }) => id)).toEqual(docs.map(({ id }) => id));
    expect(recentDocsOf(docs, "slides").map(({ id }) => id)).toEqual([deck.id, ownDeck.id]);
    const older = docOf(6, { editedAt: "not a date", updatedAt: editedAt(0) });
    expect(recentDocsOf([prose, older], "all", 1).map(({ id }) => id)).toEqual([older.id]);
  });

  it("never offers a deck or a Space's doc to share in a conversation", () => {
    const tab = conversationDocsOf(
      { kind: "channel", channelId: "c1", name: "launch" },
      [
        prose,
        ownDeck,
        deck,
        docOf(8, {
          sharedChannelIds: ["c1"],
          sharedChannels: [{ channelId: "c1", name: "launch", role: "view" }],
          isShared: true,
        }),
      ],
      ada.id,
    );
    expect(tab?.kind === "channel" ? tab.shareable.map(({ id }) => id) : []).toEqual([prose.id]);
  });
});

describe("cacheDb Spaces", () => {
  it("keeps a workspace's Spaces, and drops them with the rest of what the server answers again", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    expect(await cache.loadSpaceList("ada", "w1")).toBeUndefined();
    const spaces = [
      summaryOf(spaceId, "Launch", { position: "a0", folders: [folderOf(1, "Research")] }),
      // As an app from before the order saved it.
      summaryOf(otherSpaceId, "Design"),
    ];
    await cache.saveSpaceList("ada", "w1", spaces, 1);
    expect(await cache.loadSpaceList("ada", "w1")).toEqual(spaces);
    expect(await cache.loadSpaceList("ada", "w2")).toBeUndefined();
    await cache.saveSpaceList("ada", "w1", [], 2);
    expect(await cache.loadSpaceList("ada", "w1")).toEqual([]);
    await cache.saveSpaceList("ada", "w1", spaces, 3);
    await cache.clearRefetchable();
    expect(await cache.loadSpaceList("ada", "w1")).toBeUndefined();
  });
});

const setup = async (listed: ReadonlyArray<SpaceSummary>) => {
  let served = listed;
  const cache = await openCacheDb(nodeSqliteDriver());
  /** Every doc the person has on the server; each list answers from it. */
  let servedDocs: ReadonlyArray<Doc> = [
    docOf(1, { kind: "slides", spaceId, isShared: true, spaceFolderId: null }),
  ];
  const serveDoc = (doc: Doc) => {
    servedDocs = [doc, ...servedDocs.filter(({ id }) => id !== doc.id)];
    return doc;
  };
  let docsRead = 0;
  const participants = new Set<WorkspaceParticipant>();
  const homes = new Map<string, ApiResult<SpaceDetails>>();
  const created: Array<unknown> = [];
  const refusedFolder: ApiResult<never> = {
    ok: false,
    error: { kind: "refused", tag: "SpaceFolderNotFound", status: 404 },
  };
  let folders: ReadonlyArray<SpaceFolder> = [];
  /** The server's folders of every Space changed: its lists say so from now on. */
  const serveFolders = (next: ReadonlyArray<SpaceFolder>) => {
    folders = next;
    served = served.map((space) => ({ ...space, folders }));
  };
  const api: SpacesServices["api"] = {
    listSpaces: () => Promise.resolve(ok({ _tag: "SpaceList", spaces: served })),
    createSpace: (_token, _workspaceId, request) => {
      created.push(request);
      const made = detailsOf(summaryOf(otherSpaceId, request.name));
      served = [...served, summaryOf(otherSpaceId, request.name)];
      return Promise.resolve(ok(made));
    },
    getSpace: (_token, _workspaceId, id) =>
      Promise.resolve(
        homes.get(id) ?? ok(detailsOf(served.find((s) => s.id === id) ?? summaryOf(id, "Launch"))),
      ),
    updateSpace: unexpected,
    deleteSpace: unexpected,
    listSpaceDocs: (_token, _workspaceId, id) => {
      const home = homes.get(id);
      return Promise.resolve(
        home?.ok === false ? home : ok({ _tag: "SpaceDocList", docs: spaceDocsOf(servedDocs, id) }),
      );
    },
    createSpaceDoc: (_token, _workspaceId, id, request) =>
      Promise.resolve(
        ok(
          serveDoc(
            docOf(9, {
              kind: request?.kind ?? "doc",
              spaceId: id,
              spaceFolderId: request?.folderId ?? null,
            }),
          ),
        ),
      ),
    setSpaceMember: unexpected,
    removeSpaceMember: unexpected,
    leaveSpace: (_token, _workspaceId, id) => {
      served = served.filter((space) => space.id !== id);
      return Promise.resolve(ok({ _tag: "SpaceLeft", id }));
    },
    moveDocToSpace: unexpected,
    getDocDetails: (_token, _workspaceId, docId) => {
      const doc = servedDocs.find(({ id }) => id === docId);
      return Promise.resolve(
        doc === undefined
          ? { ok: false, error: { kind: "refused", tag: "DocNotFound", status: 404 } }
          : ok(detailsOfDoc(doc)),
      );
    },
    setDocSpaceFolder: (_token, _workspaceId, docId, folderId) =>
      Promise.resolve(
        folderId === null || folders.some(({ id }) => id === folderId)
          ? ok(serveDoc(docOf(1, { id: docId, kind: "slides", spaceId, spaceFolderId: folderId })))
          : refusedFolder,
      ),
    createSpaceFolder: (_token, _workspaceId, _spaceId, name) => {
      const folder = folderOf(folders.length + 1, name);
      serveFolders([...folders, folder]);
      return Promise.resolve(ok(folder));
    },
    renameSpaceFolder: (_token, _workspaceId, _spaceId, folderId, name) => {
      const folder = folders.find(({ id }) => id === folderId);
      if (folder === undefined) return Promise.resolve(refusedFolder);
      serveFolders(folders.map((each) => (each === folder ? { ...each, name } : each)));
      return Promise.resolve(ok({ ...folder, name }));
    },
    deleteSpaceFolder: (_token, _workspaceId, _spaceId, folderId) => {
      serveFolders(folders.filter(({ id }) => id !== folderId));
      return Promise.resolve(ok({ _tag: "SpaceFolderDeleted", id: folderId }));
    },
  };
  const docsApi: DocsListServices["api"] = {
    listDocs: () => {
      docsRead += 1;
      // Nobody lists a doc of a Space they are not in.
      const docs = servedDocs.filter(
        (doc) =>
          doc.spaceId === null ||
          (served.some(({ id }) => id === doc.spaceId) && homes.get(doc.spaceId)?.ok !== false),
      );
      return Promise.resolve(ok({ _tag: "DocList", docs, folders: [] }));
    },
    createDoc: unexpected,
    renameDoc: unexpected,
    moveDoc: unexpected,
    deleteDoc: (_token, _workspaceId, docId) => {
      servedDocs = servedDocs.filter(({ id }) => id !== docId);
      return Promise.resolve(ok({ _tag: "DocDeleted", id: docId }));
    },
    createDocFolder: unexpected,
    renameDocFolder: unexpected,
    deleteDocFolder: unexpected,
  };
  const shared = {
    cache: () => cache,
    workspace: {
      attach: (next: WorkspaceParticipant) => {
        participants.add(next);
        return () => {
          participants.delete(next);
        };
      },
    },
    now: () => 1,
    onSessionEnded: noop,
  };
  const docsList = createDocsListController({
    ...shared,
    api: docsApi,
    docs: { onDocsChanged: () => noop, closeAndForget: () => Promise.resolve() },
  });
  docsList.start();
  const spaces = createSpacesController({ ...shared, api, docsList });
  spaces.start();
  const bind = (binding: WorkspaceBinding | null) => {
    for (const participant of participants) participant.bind(binding);
  };
  const hear = (notice: LiveNotice) => {
    for (const participant of participants) participant.heard(notice);
  };
  const connect = (status: LiveStatus) => {
    for (const participant of participants) participant.liveStatus(status);
  };
  return {
    spaces,
    docsList,
    /** The server's answers; a test may put its own in place of one. */
    api,
    docsApi,
    cache,
    homes,
    bind,
    hear,
    connect,
    created,
    serve: (next: ReadonlyArray<SpaceSummary>) => {
      served = next;
    },
    docsRead: () => docsRead,
    /** A doc as the server has it from now on. */
    serveDoc,
    /** The docs a Space's page shows, by id. */
    docsIn: (id: string) => spaceDocsOf(docsList.getSnapshot().docs, id).map((doc) => doc.id),
  };
};

const acme: WorkspaceBinding = {
  accountId: ada.id,
  workspaceId: acmeWorkspace.id,
  token: "t-ada",
};

/** A Space's home open, with one folder in it. */
const openLaunch = async () => {
  const folder = folderOf(1, "Research");
  const run = await setup([summaryOf(spaceId, "Launch", { position: null, folders: [folder] })]);
  run.bind(acme);
  await settle();
  await run.spaces.openHome(spaceId);
  const folders = () => {
    const { spaces, homes } = run.spaces.getSnapshot();
    return [spaces[0]?.folders, homes[spaceId]?.details?.folders].map((held) =>
      held?.map(({ name }) => name),
    );
  };
  return { run, folder, folders };
};

describe("Spaces controller", () => {
  const gone: ApiResult<never> = {
    ok: false,
    error: { kind: "refused", tag: "SpaceNotFound", status: 404 },
  };

  it("opens from the phone's copy, then lists the server's Spaces by name and keeps them", async () => {
    const run = await setup([summaryOf(spaceId, "Zeta"), summaryOf(otherSpaceId, "Alpha")]);
    await run.cache.saveSpaceList(ada.id, acmeWorkspace.id, [summaryOf(spaceId, "Cached")], 0);
    run.bind(acme);
    await settle();
    expect(run.spaces.getSnapshot()).toMatchObject({ status: "ready", fromCache: false });
    expect(run.spaces.getSnapshot().spaces.map(({ name }) => name)).toEqual(["Alpha", "Zeta"]);
    expect(
      (await run.cache.loadSpaceList(ada.id, acmeWorkspace.id))?.map(({ name }) => name),
    ).toEqual(["Alpha", "Zeta"]);
  });

  it("reads the list again when the room says Spaces changed", async () => {
    const run = await setup([summaryOf(spaceId, "Launch")]);
    run.bind(acme);
    await settle();
    run.serve([summaryOf(spaceId, "Launch"), summaryOf(otherSpaceId, "Design")]);
    run.hear({ _tag: "SpacesChanged" });
    await settle();
    expect(run.spaces.getSnapshot().spaces.map(({ name }) => name)).toEqual(["Design", "Launch"]);
  });

  it("opens a home with its members and docs, and marks a Space gone for the person", async () => {
    const run = await setup([summaryOf(spaceId, "Launch")]);
    run.bind(acme);
    await settle();
    await run.spaces.openHome(spaceId);
    const home = run.spaces.getSnapshot().homes[spaceId];
    expect(home?.details?.members.map(({ name }) => name)).toEqual([ada.name, bram.name]);
    expect(run.docsIn(spaceId)).toEqual([docIdOf(1)]);
    run.homes.set(spaceId, gone);
    await run.spaces.openHome(spaceId);
    expect(run.spaces.getSnapshot().homes[spaceId]?.missing).toBe(true);
    expect(run.spaces.getSnapshot().spaces).toEqual([]);
    expect(run.docsIn(spaceId)).toEqual([]);
  });

  it("makes a Space, refuses a blank name, and makes a deck in it that the docs list keeps", async () => {
    const run = await setup([]);
    run.bind(acme);
    await settle();
    expect(await run.spaces.createSpace("   ")).toEqual({
      ok: false,
      problem: "A Space name needs 1 to 100 characters.",
    });
    const made = await run.spaces.createSpace("  Launch  ");
    expect(made.ok && made.value.name).toBe("Launch");
    expect(run.spaces.getSnapshot().spaces.map(({ id }) => id)).toEqual([otherSpaceId]);
    const deck = await run.spaces.createSpaceDoc(otherSpaceId, "slides");
    expect(deck.ok && [deck.value.kind, deck.value.spaceId]).toEqual(["slides", otherSpaceId]);
    expect(run.docsIn(otherSpaceId)).toEqual([docIdOf(9)]);
  });

  it("makes a Space with its first people in the one request, or with nobody", async () => {
    const run = await setup([]);
    run.bind(acme);
    await settle();
    await run.spaces.createSpace("Alone", { userIds: [], role: "edit" });
    await run.spaces.createSpace("Team", { userIds: [bram.id], role: "view" });
    expect(run.created).toEqual([
      { name: "Alone" },
      { name: "Team", members: { userIds: [bram.id], role: "view" } },
    ]);
  });

  it("keeps the person's own order, the phone's copy included, when a home is read", async () => {
    const run = await setup([
      summaryOf(spaceId, "Alpha", { position: "a1", folders: [folderOf(1, "Research")] }),
      summaryOf(otherSpaceId, "Zeta", { position: "a0", folders: [] }),
    ]);
    run.bind(acme);
    await settle();
    await run.spaces.openHome(spaceId);
    const listed = run.spaces.getSnapshot().spaces;
    expect(namesOf(listed)).toEqual(["Zeta", "Alpha"]);
    // The home's answer keeps the Space's place and folders in the list.
    expect(listed[1]).toMatchObject({ position: "a1", folders: [{ name: "Research" }] });
    expect(namesOf(await run.cache.loadSpaceList(ada.id, acmeWorkspace.id))).toEqual([
      "Zeta",
      "Alpha",
    ]);
  });

  it("makes, renames and deletes a Space's folder, in the list and its home", async () => {
    const run = await setup([summaryOf(spaceId, "Launch", { position: null, folders: [] })]);
    run.bind(acme);
    await settle();
    await run.spaces.openHome(spaceId);
    const names = () => {
      const { spaces, homes } = run.spaces.getSnapshot();
      return [spaces[0]?.folders, homes[spaceId]?.details?.folders].map((folders) =>
        folders?.map(({ name }) => name),
      );
    };
    expect(await run.spaces.createFolder(spaceId, "  ")).toEqual({
      ok: false,
      problem: "A folder name needs 1 to 100 characters.",
    });
    expect((await run.spaces.createFolder(spaceId, " Research ")).ok).toBe(true);
    expect(names()).toEqual([["Research"], ["Research"]]);
    expect((await run.spaces.renameFolder(spaceId, folderIdOf(1), "Notes")).ok).toBe(true);
    expect(names()).toEqual([["Notes"], ["Notes"]]);
    expect(await run.spaces.deleteFolder(spaceId, folderIdOf(1))).toEqual({
      ok: true,
      value: undefined,
    });
    await settle();
    expect(names()).toEqual([[], []]);
    expect(await run.spaces.renameFolder(spaceId, folderIdOf(1), "Back")).toEqual({
      ok: false,
      problem: "That folder isn't there any more.",
    });
  });

  it("makes a doc in a folder and moves one between folders: both lists show it", async () => {
    const run = await setup([summaryOf(spaceId, "Launch", { position: null, folders: [] })]);
    run.bind(acme);
    await settle();
    await run.spaces.openHome(spaceId);
    await run.spaces.createFolder(spaceId, "Research");
    const made = await run.spaces.createSpaceDoc(spaceId, "doc", folderIdOf(1));
    expect(made.ok && made.value.spaceFolderId).toBe(folderIdOf(1));
    expect((await run.spaces.moveDocToFolder(spaceId, docIdOf(1), folderIdOf(1))).ok).toBe(true);
    const inFolder = spaceDocsOf(run.docsList.getSnapshot().docs, spaceId).filter(
      (doc) => doc.spaceFolderId === folderIdOf(1),
    );
    expect(new Set(inFolder.map(({ id }) => id))).toEqual(new Set([docIdOf(9), docIdOf(1)]));
    expect(await run.spaces.moveDocToFolder(spaceId, docIdOf(1), folderIdOf(7))).toEqual({
      ok: false,
      problem: "That folder isn't there any more.",
    });
  });

  it("asks about a move from the Spaces and the doc as they are now, not as last heard", async () => {
    const alone = summaryOf(spaceId, "Launch", { memberCount: 1 });
    const run = await setup([alone]);
    run.bind(acme);
    await settle();
    const doc = docOf(1);
    run.serveDoc(doc);
    expect(await run.spaces.questionOfMove(doc, spaceId)).toEqual({ ok: true, value: null });
    // Shared since, and no notice of it reached the phone.
    run.serveDoc({ ...doc, hasPublicLink: true });
    const shared = await run.spaces.questionOfMove(doc, spaceId);
    expect(shared.ok && shared.value?.message).toContain("Its own sharing ends: public link.");
    // Someone joined the Space, unheard too.
    run.serveDoc(doc);
    run.homes.set(spaceId, ok(detailsOf({ ...alone, memberCount: 2 })));
    const joined = await run.spaces.questionOfMove(doc, spaceId);
    expect(joined.ok && joined.value?.message).toContain("Only the 2 members of Launch");
    expect(run.spaces.getSnapshot().spaces[0]?.memberCount).toBe(2);
  });

  it("moves nothing when the doc or a Space cannot be read, or the doc has moved", async () => {
    const run = await setup([summaryOf(spaceId, "Launch"), summaryOf(otherSpaceId, "Design")]);
    run.bind(acme);
    await settle();
    const doc = docOf(4);
    // The server answers no such doc.
    expect((await run.spaces.questionOfMove(doc, spaceId)).ok).toBe(false);
    run.serveDoc({ ...doc, spaceId: otherSpaceId });
    expect(await run.spaces.questionOfMove(doc, spaceId)).toEqual({
      ok: false,
      problem: "The list changed in the meantime. Try again.",
    });
    run.homes.set(spaceId, { ok: false, error: { kind: "offline", reason: "network" } });
    run.serveDoc(doc);
    expect((await run.spaces.questionOfMove(doc, spaceId)).ok).toBe(false);
    const inLaunch = docOf(1, { spaceId, isShared: true });
    run.serveDoc(inLaunch);
    expect((await run.spaces.questionOfMove(inLaunch, otherSpaceId)).ok).toBe(false);
  });

  it("names the doc's Space when it moves in it, and reads all again when it is not there", async () => {
    const run = await setup([
      summaryOf(spaceId, "Launch", { position: null, folders: [] }),
      summaryOf(otherSpaceId, "Design", { position: null, folders: [] }),
    ]);
    run.bind(acme);
    await settle();
    await run.spaces.openHome(spaceId);
    const asked: Array<unknown> = [];
    run.api.setDocSpaceFolder = (_token, _workspaceId, ...rest) => {
      asked.push(rest);
      return Promise.resolve({
        ok: false,
        error: { kind: "refused", tag: "DocPlaceChanged", status: 409 },
      });
    };
    // Its owner moved it elsewhere, unheard.
    run.serveDoc(docOf(1, { spaceId: otherSpaceId, isShared: true }));
    const before = run.docsRead();
    expect(await run.spaces.moveDocToFolder(spaceId, docIdOf(1), null)).toEqual({
      ok: false,
      problem: "The list changed in the meantime. Try again.",
    });
    expect(asked).toEqual([[docIdOf(1), null, spaceId]]);
    await settle();
    expect(run.docsRead()).toBeGreaterThan(before);
    expect([run.docsIn(spaceId), run.docsIn(otherSpaceId)]).toEqual([[], [docIdOf(1)]]);
  });

  describe("late answers", () => {
    it("never bring back a folder a newer read says is gone, made or renamed", async () => {
      const { run, folder, folders } = await openLaunch();
      const made = deferred<ApiResult<SpaceFolder>>();
      const renamed = deferred<ApiResult<SpaceFolder>>();
      run.api.createSpaceFolder = () => made.promise;
      run.api.renameSpaceFolder = () => renamed.promise;
      const making = run.spaces.createFolder(spaceId, "Drafts");
      const renaming = run.spaces.renameFolder(spaceId, folder.id, "Notes");
      // Both were done, and someone deleted both folders, before the answers came.
      run.serve([summaryOf(spaceId, "Launch", { position: null, folders: [] })]);
      run.hear({ _tag: "SpacesChanged" });
      await settle();
      expect(folders()).toEqual([[], []]);
      made.resolve(ok(folderOf(2, "Drafts")));
      renamed.resolve(ok({ ...folder, name: "Notes" }));
      expect([(await making).ok, (await renaming).ok]).toEqual([true, true]);
      expect(folders()).toEqual([[], []]);
    });

    it("never undo a later rename of the same folder", async () => {
      const { run, folder, folders } = await openLaunch();
      const answers = [deferred<ApiResult<SpaceFolder>>(), deferred<ApiResult<SpaceFolder>>()];
      let calls = 0;
      run.api.renameSpaceFolder = () => {
        const answer = answers[calls];
        calls += 1;
        return answer === undefined ? unexpected() : answer.promise;
      };
      const first = run.spaces.renameFolder(spaceId, folder.id, "One");
      const second = run.spaces.renameFolder(spaceId, folder.id, "Two");
      const two = { ...folder, name: "Two" };
      run.serve([summaryOf(spaceId, "Launch", { position: null, folders: [two] })]);
      answers[1]?.resolve(ok(two));
      await second;
      answers[0]?.resolve(ok({ ...folder, name: "One" }));
      await first;
      expect(folders()).toEqual([["Two"], ["Two"]]);
    });

    it("never bring back a Space the person is out of, from its page or a change in it", async () => {
      const { run } = await openLaunch();
      const details = detailsOf(summaryOf(spaceId, "Launch"));
      const page = deferred<ApiResult<SpaceDetails>>();
      const role = deferred<ApiResult<SpaceDetails>>();
      run.api.setSpaceMember = () => role.promise;
      const changing = run.spaces.setMemberRole(spaceId, bram.id, "edit");
      run.api.getSpace = () => page.promise;
      const reading = run.spaces.refreshHome(spaceId);
      run.serve([]);
      await run.spaces.refresh();
      expect(run.spaces.getSnapshot().spaces).toEqual([]);
      page.resolve(ok(details));
      await reading;
      expect(run.spaces.getSnapshot().homes[spaceId]).toMatchObject({
        missing: true,
        details: null,
      });
      role.resolve(ok(details));
      await changing;
      expect(run.spaces.getSnapshot().spaces).toEqual([]);
      expect(run.spaces.getSnapshot().homes[spaceId]?.missing).toBe(true);
    });

    it("of the list never bring back a Space its own page found gone, or its older name", async () => {
      const { run } = await openLaunch();
      const list = deferred<ApiResult<SpaceList>>();
      run.api.listSpaces = () => list.promise;
      const listing = run.spaces.refresh();
      run.homes.set(spaceId, gone);
      await run.spaces.refreshHome(spaceId);
      expect(run.spaces.getSnapshot().spaces).toEqual([]);
      run.homes.set(otherSpaceId, ok(detailsOf(summaryOf(otherSpaceId, "Renamed"))));
      await run.spaces.openHome(otherSpaceId);
      list.resolve(
        ok({
          _tag: "SpaceList",
          spaces: [summaryOf(spaceId, "Launch"), summaryOf(otherSpaceId, "Design")],
        }),
      );
      await listing;
      expect(namesOf(run.spaces.getSnapshot().spaces)).toEqual(["Renamed"]);
      expect(run.spaces.getSnapshot().homes[spaceId]?.missing).toBe(true);
    });

    it("of a page never bring back a document deleted meanwhile", async () => {
      const { run } = await openLaunch();
      expect(run.docsIn(spaceId)).toEqual([docIdOf(1)]);
      const page = deferred<ApiResult<SpaceDocList>>();
      const older = ok<SpaceDocList>({ _tag: "SpaceDocList", docs: [docOf(1, { spaceId })] });
      run.api.listSpaceDocs = () => page.promise;
      const reading = run.spaces.refreshHome(spaceId);
      await run.docsList.deleteDoc(docIdOf(1));
      expect(run.docsIn(spaceId)).toEqual([]);
      page.resolve(older);
      await reading;
      expect(run.docsIn(spaceId)).toEqual([]);
    });
  });

  describe("two answers about the same thing", () => {
    it("show a doc that moved in at once, when only the Space's list has it yet", async () => {
      const { run } = await openLaunch();
      const own = docOf(2, { title: "From Personal" });
      run.serveDoc(own);
      await run.docsList.refresh();
      expect(run.docsIn(spaceId)).toEqual([docIdOf(1)]);
      // It moves into the Space on another device, and the docs list does not answer yet.
      run.docsApi.listDocs = () => deferred<ApiResult<DocList>>().promise;
      run.serveDoc({ ...own, spaceId, isShared: true });
      await run.spaces.refreshHome(spaceId);
      expect(new Set(run.docsIn(spaceId))).toEqual(new Set([docIdOf(1), docIdOf(2)]));
      const { docs, problem } = run.docsList.getSnapshot();
      expect(problem).toBeNull();
      // It is in one place, not in Personal too.
      expect(docs.filter(({ id }) => id === docIdOf(2))).toHaveLength(1);
    });

    it("let the docs list say it when its read started last, whichever answers first", async () => {
      const { run } = await openLaunch();
      const page = deferred<ApiResult<SpaceDocList>>();
      const list = deferred<ApiResult<DocList>>();
      run.api.listSpaceDocs = () => page.promise;
      run.docsApi.listDocs = () => list.promise;
      const reading = run.spaces.refreshHome(spaceId);
      const listing = run.docsList.refresh();
      const inSpace = docOf(1, { spaceId, isShared: true });
      // The doc was renamed, and another came, between the two reads.
      list.resolve(
        ok({
          _tag: "DocList",
          docs: [{ ...inSpace, title: "Renamed" }, docOf(3, { spaceId, isShared: true })],
          folders: [],
        }),
      );
      await listing;
      page.resolve(ok({ _tag: "SpaceDocList", docs: [{ ...inSpace, title: "Old" }] }));
      await reading;
      expect(
        spaceDocsOf(run.docsList.getSnapshot().docs, spaceId).map(({ title }) => title),
      ).toEqual(["Renamed", "Doc 3"]);
    });

    it("drop a doc its Space no longer has, and ask the docs list where it is", async () => {
      const { run } = await openLaunch();
      run.serveDoc(docOf(1));
      const before = run.docsRead();
      await run.spaces.refreshHome(spaceId);
      expect(run.docsIn(spaceId)).toEqual([]);
      await settle();
      expect(run.docsRead()).toBe(before + 1);
      expect(run.docsList.getSnapshot().docs.map((doc) => doc.spaceId)).toEqual([null]);
    });

    it("keep a deleted folder off the page when only the list has said it is gone", async () => {
      const { run, folders } = await openLaunch();
      const page = deferred<ApiResult<SpaceDetails>>();
      const read = run.api.getSpace;
      run.api.getSpace = () => page.promise;
      // The page is read while the folder is there, the list after it went.
      const reading = run.spaces.refreshHome(spaceId);
      const before = await read("t", "w", spaceId);
      run.serve([
        summaryOf(spaceId, "Launch", {
          position: null,
          folders: [],
          role: "view",
          memberCount: 9,
        }),
      ]);
      await run.spaces.refresh();
      page.resolve(before);
      await reading;
      expect(folders()).toEqual([[], []]);
      // So with every other thing both of them say.
      const { spaces, homes } = run.spaces.getSnapshot();
      for (const space of [spaces[0], homes[spaceId]?.details]) {
        expect(space).toMatchObject({ role: "view", memberCount: 9 });
      }
    });

    it("let the page say it when its read started last, in the list too", async () => {
      const { run, folders } = await openLaunch();
      run.serve([summaryOf(spaceId, "Renamed", { position: null, folders: [], role: "comment" })]);
      await run.spaces.refreshHome(spaceId);
      expect(folders()).toEqual([[], []]);
      expect(run.spaces.getSnapshot().spaces[0]).toMatchObject({
        name: "Renamed",
        role: "comment",
      });
    });

    it("offer a doc's folders in a Space only its page could be read of", async () => {
      const run = await setup([
        summaryOf(spaceId, "Launch", { position: null, folders: [folderOf(1, "Research")] }),
      ]);
      run.api.listSpaces = () =>
        Promise.resolve({ ok: false, error: { kind: "offline", reason: "network" } });
      run.bind(acme);
      await settle();
      expect(run.spaces.getSnapshot()).toMatchObject({ spaces: [] });
      await run.spaces.openHome(spaceId);
      const { spaces, homes, problem } = run.spaces.getSnapshot();
      expect(problem).not.toBeNull();
      const [doc] = spaceDocsOf(run.docsList.getSnapshot().docs, spaceId);
      if (doc === undefined) {
        throw new Error("The page has no doc.");
      }
      // What the menu and the Move to folder sheet read (`useDocActions.ts`).
      const space = spaceForActions(doc, spaces, (id) => homes[id]?.details ?? null);
      const actions = docActionsOf(doc, { id: ada.id, role: "member" }, space);
      expect(actions.canMoveToFolder).toBe(true);
      expect(moveTargetsOf(doc, space?.folders ?? []).map(({ name }) => name)).toEqual([
        "Not in a folder",
        "Research",
      ]);
    });
  });

  it("asks about one move at a time, and about the next once the first is answered", async () => {
    const run = await setup([summaryOf(spaceId, "Launch", { memberCount: 1 })]);
    run.bind(acme);
    await settle();
    const plan = docOf(1, { title: "Plan" });
    const notes = docOf(2, { title: "Notes", hasPublicLink: true });
    run.serveDoc(plan);
    const first = run.spaces.questionOfMove(plan, spaceId);
    expect(await run.spaces.questionOfMove(notes, spaceId)).toEqual({
      ok: false,
      problem: "Checking who can open Plan. Try again in a moment.",
    });
    expect(await first).toEqual({ ok: true, value: null });
    run.serveDoc(notes);
    const next = await run.spaces.questionOfMove(notes, spaceId);
    expect(next.ok && next.value?.title).toBe("Move “Notes” to Launch?");
  });

  it("counts a home as read only by this visit's answer, and not once a read failed", async () => {
    const run = await setup([summaryOf(spaceId, "Launch")]);
    run.bind(acme);
    await settle();
    const home = () => run.spaces.getSnapshot().homes[spaceId];
    await run.spaces.openHome(spaceId);
    expect(home()?.read).toBe(true);
    const visit = run.spaces.openHome(spaceId);
    // The earlier visit's docs still show, and say nothing for sure.
    expect(home()?.read).toBe(false);
    expect(run.docsIn(spaceId)).toEqual([docIdOf(1)]);
    await visit;
    expect(home()?.read).toBe(true);
    run.homes.set(spaceId, { ok: false, error: { kind: "offline", reason: "network" } });
    await run.spaces.refreshHome(spaceId);
    expect(home()?.read).toBe(false);
    expect(home()?.problem).not.toBeNull();
  });

  it("reads an open home again when a new token drops the read under way", async () => {
    const run = await setup([summaryOf(spaceId, "Launch")]);
    run.bind(acme);
    await settle();
    void run.spaces.openHome(spaceId);
    run.bind({ ...acme, token: "t-new" });
    await settle();
    expect(run.spaces.getSnapshot().homes[spaceId]?.read).toBe(true);
  });

  it("knows who is here while the room is connected, and nothing once it is not", async () => {
    const run = await setup([summaryOf(spaceId, "Launch")]);
    run.bind(acme);
    await settle();
    const counts = () =>
      Object.values(run.spaces.getSnapshot().hereNow).map(({ docId, count }) => [docId, count]);
    run.connect("connected");
    run.hear({
      _tag: "Hello",
      protocolVersion: 1,
      people: [],
      hereNow: [{ spaceId, docId: docIdOf(1), count: 2 }],
    });
    run.hear({ _tag: "SpaceDocHereNow", spaceId, docId: docIdOf(2), count: 1 });
    expect(counts()).toEqual([
      [docIdOf(1), 2],
      [docIdOf(2), 1],
    ]);
    run.hear({ _tag: "SpaceDocHereNow", spaceId, docId: docIdOf(2), count: 0 });
    expect(counts()).toEqual([[docIdOf(1), 2]]);
    run.connect("offline");
    expect(counts()).toEqual([]);
    // An older server's Hello counts nobody.
    run.connect("connected");
    run.hear({ _tag: "Hello", protocolVersion: 1, people: [] });
    expect(counts()).toEqual([]);
  });

  it("leaves a Space: it goes from the list and the docs list reads again", async () => {
    const run = await setup([summaryOf(spaceId, "Launch")]);
    run.bind(acme);
    await settle();
    expect(run.docsIn(spaceId)).toEqual([docIdOf(1)]);
    const before = run.docsRead();
    expect(await run.spaces.leaveSpace(spaceId)).toEqual({ ok: true, value: undefined });
    // Not as in a Space the list has not loaded: they went with it.
    expect(run.docsIn(spaceId)).toEqual([]);
    await settle();
    expect(run.spaces.getSnapshot().spaces).toEqual([]);
    expect(run.docsRead()).toBeGreaterThan(before);
  });

  it("forgets everything when signed out", async () => {
    const run = await setup([summaryOf(spaceId, "Launch")]);
    run.bind(acme);
    await settle();
    run.bind(null);
    expect(run.spaces.getSnapshot()).toMatchObject({ status: "idle", spaces: [], homes: {} });
  });
});
