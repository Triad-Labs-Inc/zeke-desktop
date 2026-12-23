import {
  SpaceDeleted as SharedSpaceDeleted,
  SpaceDetails as SharedSpaceDetails,
  SpaceDocList as SharedSpaceDocList,
  SpaceLeft as SharedSpaceLeft,
  SpaceList as SharedSpaceList,
  SpaceSummary as SharedSpaceSummary,
} from "@zeke/shared";
import type { DocKind } from "@zeke/shared/docRules";
import { Option, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { ApiResult } from "../src/lib/apiClient.ts";
import { openCacheDb } from "../src/lib/cacheDb.ts";
import { mobileDocLiveSocketUrl, withDocKindsOnDocRoutes } from "../src/lib/docKindsRoutes.ts";
import {
  conversationDocsOf,
  docPlaceLabel,
  docsTree,
  mergedSpaceDocs,
  recentDocsOf,
  spaceDocsOf,
  spaceSummaryLine,
} from "../src/lib/docsListModel.ts";
import type { LiveNotice } from "../src/lib/liveNotices.ts";
import {
  type Doc,
  readDoc,
  readSpaceDeleted,
  readSpaceDetails,
  readSpaceDocList,
  readSpaceLeft,
  readSpaceList,
  readSpaceSummary,
  type SpaceDeleted,
  type SpaceDetails,
  type SpaceDocList,
  type SpaceLeft,
  type SpaceList,
  type SpaceSummary,
} from "../src/lib/wire.ts";
import { createSpacesController, type SpacesServices } from "../src/state/spacesController.ts";
import type { WorkspaceBinding, WorkspaceParticipant } from "../src/state/workspaceController.ts";
import { docIdOf, docOf, editedAt } from "./docsSamples.ts";
import { acmeWorkspace, ada, bram, nodeSqliteDriver, settle } from "./fakes.ts";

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

const detailsOf = (summary: SpaceSummary): SpaceDetails => ({
  ...summary,
  _tag: "SpaceDetails",
  members: [
    { userId: ada.id, name: ada.name, image: null, role: "edit" },
    { userId: bram.id, name: bram.name, image: "https://work.zeke.so/a.png", role: "view" },
  ],
});

const ok = <A>(value: A): ApiResult<A> => ({ ok: true, value });
const unexpected = () => Promise.reject(new Error("Not asked in this test."));

const sharedDecodes = (schema: Schema.Decoder<unknown>, encoded: unknown) =>
  Option.isSome(Schema.decodeUnknownOption(schema)(encoded));

describe("Space wire contracts", () => {
  const summary = summaryOf(spaceId, "Launch", { description: "Everything for the launch" });
  const details = detailsOf(summary);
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
    expectTypeOf<typeof SharedSpaceLeft.Encoded>().toExtend<SpaceLeft>();
    expectTypeOf<SpaceLeft>().toExtend<typeof SharedSpaceLeft.Encoded>();
  });

  it("reads what the shared Schemas accept, as they encode it", () => {
    const cases: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [SharedSpaceSummary, summary, readSpaceSummary],
      [SharedSpaceDetails, details, readSpaceDetails],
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

  it("keeps a Space's docs out of Private and Shared", () => {
    const tree = docsTree(docs, [], []);
    expect(tree.privateDocs.map(({ id }) => id)).toEqual([prose.id, ownDeck.id]);
    expect(tree.peopleDocs).toEqual([]);
  });

  it("says what a Space holds and who is in it", () => {
    expect(spaceSummaryLine([deck, sheet, prose, docOf(9, { kind: "sheets" })], 4)).toBe(
      "1 doc · 1 deck · 2 sheets · 4 members",
    );
    expect(spaceSummaryLine([docOf(9, { kind: "whiteboard" })], 1)).toBe("1 whiteboard · 1 member");
    expect(spaceSummaryLine([], 1)).toBe("Empty · 1 member");
  });

  it("lists Recent newest first, of the kind the pills keep", () => {
    expect(recentDocsOf(docs, "all").map(({ id }) => id)).toEqual(docs.map(({ id }) => id));
    expect(recentDocsOf(docs, "slides").map(({ id }) => id)).toEqual([deck.id, ownDeck.id]);
    const older = docOf(6, { editedAt: "not a date", updatedAt: editedAt(0) });
    expect(recentDocsOf([prose, older], "all", 1).map(({ id }) => id)).toEqual([older.id]);
  });

  it("lists a Space's docs of one kind, with those its own list answered", () => {
    expect(spaceDocsOf(docs, spaceId, "all").map(({ id }) => id)).toEqual([deck.id, sheet.id]);
    expect(spaceDocsOf(docs, spaceId, "sheets").map(({ id }) => id)).toEqual([sheet.id]);
    const fresh = docOf(0, { kind: "sheets", spaceId, isShared: true, title: "Fresh" });
    expect(mergedSpaceDocs(docs, [fresh, otherSpaceDoc], spaceId).map(({ id }) => id)).toEqual([
      fresh.id,
      deck.id,
      sheet.id,
    ]);
  });

  it("names where a doc lives", () => {
    const spaces = [summaryOf(spaceId, "Launch")];
    expect(docPlaceLabel(deck, spaces)).toBe("Launch");
    expect(docPlaceLabel(prose, spaces)).toBe("Private");
    expect(docPlaceLabel(docOf(7, { isOwner: false, isShared: true }), spaces)).toBe("Shared");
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
    const spaces = [summaryOf(spaceId, "Launch"), summaryOf(otherSpaceId, "Design")];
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

describe("Spaces controller", () => {
  const acme: WorkspaceBinding = {
    accountId: ada.id,
    workspaceId: acmeWorkspace.id,
    token: "t-ada",
  };
  const gone: ApiResult<never> = {
    ok: false,
    error: { kind: "refused", tag: "SpaceNotFound", status: 404 },
  };

  const setup = async (listed: ReadonlyArray<SpaceSummary>) => {
    let served = listed;
    const cache = await openCacheDb(nodeSqliteDriver());
    const kept: Array<Doc> = [];
    let docsRefreshed = 0;
    let participant: WorkspaceParticipant | null = null;
    const homes = new Map<string, ApiResult<SpaceDetails>>();
    const api: SpacesServices["api"] = {
      listSpaces: () => Promise.resolve(ok({ _tag: "SpaceList", spaces: served })),
      createSpace: (_token, _workspaceId, request) => {
        const made = detailsOf(summaryOf(otherSpaceId, request.name));
        served = [...served, summaryOf(otherSpaceId, request.name)];
        return Promise.resolve(ok(made));
      },
      getSpace: (_token, _workspaceId, id) =>
        Promise.resolve(homes.get(id) ?? ok(detailsOf(summaryOf(id, "Launch")))),
      updateSpace: unexpected,
      deleteSpace: unexpected,
      listSpaceDocs: (_token, _workspaceId, id) =>
        Promise.resolve(
          homes.get(id)?.ok === false
            ? gone
            : ok({ _tag: "SpaceDocList", docs: [docOf(1, { kind: "slides", spaceId: id })] }),
        ),
      createSpaceDoc: (_token, _workspaceId, id, request) =>
        Promise.resolve(ok(docOf(9, { kind: request?.kind ?? "doc", spaceId: id }))),
      setSpaceMember: unexpected,
      removeSpaceMember: unexpected,
      leaveSpace: (_token, _workspaceId, id) => {
        served = served.filter((space) => space.id !== id);
        return Promise.resolve(ok({ _tag: "SpaceLeft", id }));
      },
      moveDocToSpace: unexpected,
    };
    const spaces = createSpacesController({
      api,
      cache: () => cache,
      workspace: {
        attach: (next) => {
          participant = next;
          return () => {
            participant = null;
          };
        },
      },
      docsList: {
        keepDoc: (doc) => {
          kept.push(doc);
        },
        refresh: () => {
          docsRefreshed += 1;
          return Promise.resolve();
        },
      },
      now: () => 1,
      onSessionEnded: () => undefined,
    });
    spaces.start();
    const bind = (binding: WorkspaceBinding | null) => participant?.bind(binding);
    const hear = (notice: LiveNotice) => participant?.heard(notice);
    return {
      spaces,
      cache,
      kept,
      homes,
      bind,
      hear,
      serve: (next: ReadonlyArray<SpaceSummary>) => {
        served = next;
      },
      docsRefreshed: () => docsRefreshed,
    };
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
    expect(home?.docs?.map(({ kind }) => kind)).toEqual(["slides"]);
    run.homes.set(spaceId, gone);
    await run.spaces.openHome(spaceId);
    expect(run.spaces.getSnapshot().homes[spaceId]?.missing).toBe(true);
    expect(run.spaces.getSnapshot().spaces).toEqual([]);
  });

  it("makes a Space, refuses a blank name, and makes a deck in it that the docs list keeps", async () => {
    const run = await setup([]);
    run.bind(acme);
    await settle();
    expect(await run.spaces.createSpace("   ")).toEqual({
      ok: false,
      problem: "A space name needs 1 to 100 characters.",
    });
    const made = await run.spaces.createSpace("  Launch  ");
    expect(made.ok && made.value.name).toBe("Launch");
    expect(run.spaces.getSnapshot().spaces.map(({ id }) => id)).toEqual([otherSpaceId]);
    const deck = await run.spaces.createSpaceDoc(otherSpaceId, "slides");
    expect(deck.ok && [deck.value.kind, deck.value.spaceId]).toEqual(["slides", otherSpaceId]);
    expect(run.kept.map(({ id }) => id)).toEqual([docIdOf(9)]);
    expect(run.spaces.getSnapshot().homes[otherSpaceId]?.docs?.map(({ id }) => id)).toEqual([
      docIdOf(9),
    ]);
  });

  it("leaves a Space: it goes from the list and the docs list reads again", async () => {
    const run = await setup([summaryOf(spaceId, "Launch")]);
    run.bind(acme);
    await settle();
    expect(await run.spaces.leaveSpace(spaceId)).toEqual({ ok: true, value: undefined });
    await settle();
    expect(run.spaces.getSnapshot().spaces).toEqual([]);
    expect(run.docsRefreshed()).toBe(1);
  });

  it("forgets everything when signed out", async () => {
    const run = await setup([summaryOf(spaceId, "Launch")]);
    run.bind(acme);
    await settle();
    run.bind(null);
    expect(run.spaces.getSnapshot()).toMatchObject({ status: "idle", spaces: [], homes: {} });
  });
});
