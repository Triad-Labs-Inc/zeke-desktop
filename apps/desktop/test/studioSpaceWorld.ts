import { whiteboardToYjsUpdate } from "@zeke/doc-format/whiteboardEditing";
import { deckToYjsUpdate } from "@zeke/doc-format/deckEditing";
import { renderDocMarkdownFromUpdate } from "@zeke/doc-format/docMarkdown";
import { markdownToDoc } from "@zeke/doc-format/markdown";
import type { SpaceOpsAnswer } from "@zeke/doc-format/spaceAgentCalls";
import {
  applySpaceDeckOps,
  isEmptySpaceDeckChange,
  readSpaceDeck,
  type SpaceDeckChanges,
  spaceDeckPage,
} from "@zeke/doc-format/spaceDeckAgents";
import {
  applySpaceWorkbookOps,
  isEmptySpaceWorkbookChange,
  readSpaceWorkbook,
  type SpaceWorkbookChanges,
  spaceWorkbookPage,
} from "@zeke/doc-format/spaceWorkbookAgents";
import {
  applySpaceBoardOps,
  isEmptySpaceBoardChange,
  readSpaceBoard,
  type SpaceBoardOpsAnswer,
  studioBoardItemMark,
} from "@zeke/doc-format/studioBoardAgents";
import {
  applyStudioDocOps,
  readStudioDocBlocks,
  writtenDocBlocks,
} from "@zeke/doc-format/studioDocAgents";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import {
  type BoardAgentEditAnswer,
  type DeckAgentEditAnswer,
  type DocAgentEditAnswer,
  DocDetails,
  DocList,
  type EditBoardWithAgentRequest,
  type EditDeckWithAgentRequest,
  type EditDocWithAgentRequest,
  type EditWorkbookWithAgentRequest,
  SpaceList,
  type WorkbookAgentEditAnswer,
} from "@zeke/shared";
import { defaultStudioSlideTheme } from "@zeke/shared/studioSlides";
import { Effect, Schema } from "effect";
import { mergeUpdates } from "yjs";
import type { StudioNotices } from "../src/main/studio/StudioSending.ts";
import {
  SpaceWriteFailed,
  type StudioSpaceWriting,
} from "../src/main/studio/StudioSpaceWriting.ts";
import {
  type StudioWorkspaceService,
  WorkspaceReadFailed,
} from "../src/main/studio/StudioWorkspace.ts";
import { fakeDoc } from "./fakeDocs.ts";
import { fakeSpaceSummary } from "./fakeSpaces.ts";
import { uuid } from "./studioSendingWorld.ts";
import { noStudioWorkspace } from "./studioStoreTestHelpers.ts";

/** Spaces and a Personal whose docs of every kind agents change, in memory, with the person as `acct-a`. */

export const spaceIds = { launch: uuid(31), research: uuid(32) } as const;
export const docIds = {
  plan: uuid(41),
  notes: uuid(42),
  findings: uuid(43),
  board: uuid(44),
  mine: uuid(45),
  ideas: uuid(46),
  myBoard: uuid(47),
  deck: uuid(48),
  budget: uuid(49),
  myDeck: uuid(50),
  myBudget: uuid(51),
  diary: uuid(52),
  shared: uuid(53),
} as const;

const jonah = { userId: "jonah", name: "Jonah Reyes" };

type Role = "view" | "comment" | "edit";
interface WorldDoc {
  title: string;
  kind: "doc" | "whiteboard" | "slides" | "sheets";
  spaceId: string | null;
  update: Uint8Array;
  /** Jonah's own, which he shared with the person to edit. */
  isJonahs?: true;
}

const docOf = (title: string, spaceId: string | null, markdown = ""): WorldDoc => ({
  title,
  kind: "doc",
  spaceId,
  update: markdownToDoc(markdown)!.update,
});

const sticky = (id: string, x: number, text: string) =>
  ({ id, order: `a${x}`, type: "sticky", box: [x, 0, 148, 148], color: "yellow", text }) as const;
/** With two notes, and a card of the plan, whose words are not on the board. */
const boardOf = (title: string, spaceId: string | null): WorldDoc => ({
  title,
  kind: "whiteboard",
  spaceId,
  update: whiteboardToYjsUpdate({
    look: "clean",
    items: [
      sticky("hello", 1, "Say hello"),
      sticky("tour", 201, "Show a tour"),
      {
        id: "card",
        order: "a3",
        type: "card",
        box: [400, 0, 320, 220],
        target: { kind: "doc", docId: docIds.plan },
      },
    ],
  }),
});

const slideOf = (id: string, words: string) => ({
  id,
  title: words,
  elements: [
    {
      id: `${id}-text`,
      kind: "text",
      x: 80,
      y: 80,
      width: 900,
      height: 120,
      paragraphs: [{ runs: [{ text: words }] }],
    } as const,
  ],
});

const deckOf = (title: string, spaceId: string | null): WorldDoc => {
  return {
    title,
    kind: "slides",
    spaceId,
    update: deckToYjsUpdate({
      schemaVersion: 2,
      width: 1280,
      height: 720,
      theme: defaultStudioSlideTheme,
      slides: [
        slideOf("first", "December update"),
        slideOf("second", "We ship when the build passes"),
      ],
    }),
  };
};

const workbookOf = (title: string, spaceId: string | null): WorldDoc => ({
  title,
  kind: "sheets",
  spaceId,
  update: workbookToYjsUpdate({
    schemaVersion: 1,
    sheets: [
      {
        sheetId: "checks",
        name: "Checks",
        index: 0,
        cells: { A1: { input: "Signed build" }, B1: { input: "To do" }, A2: { input: "Notes" } },
      },
      { sheetId: "later", name: "Later", index: 1, cells: { A1: { input: "Party" } } },
    ],
    charts: [],
  }),
});

type Op = Readonly<Record<string, unknown>>;
type AgentRequest =
  | EditDocWithAgentRequest
  | EditBoardWithAgentRequest
  | EditDeckWithAgentRequest
  | EditWorkbookWithAgentRequest;

const decodeSpaces = Schema.decodeUnknownSync(SpaceList);
const decodeDocs = Schema.decodeUnknownSync(DocList);
const decodeDetails = Schema.decodeUnknownSync(DocDetails);

const seenOf = ({ seen }: EditDeckWithAgentRequest | EditWorkbookWithAgentRequest) => ({
  title: seen.title,
  parts: new Map(seen.parts.map(({ id, mark }) => [id, mark])),
});

export const makeSpaceWorld = () => {
  const docs = new Map<string, WorldDoc>([
    [
      docIds.plan,
      docOf("Launch plan", spaceIds.launch, "Ship on Monday.\n\nTell the team.\n\nCelebrate."),
    ],
    [docIds.notes, docOf("Notes", spaceIds.launch, "Nothing yet.")],
    [docIds.findings, docOf("Findings", spaceIds.research, "People like it.")],
    [docIds.board, boardOf("Board", spaceIds.launch)],
    [docIds.ideas, boardOf("Onboarding ideas", spaceIds.research)],
    [docIds.myBoard, boardOf("My board", null)],
    [docIds.deck, deckOf("December update", spaceIds.launch)],
    [docIds.budget, workbookOf("Release checklist", spaceIds.launch)],
    [docIds.myDeck, deckOf("My deck", null)],
    [docIds.myBudget, workbookOf("My budget", null)],
    [docIds.mine, docOf("Mine", null, "Private words.")],
    [docIds.diary, docOf("Diary", null, "Dear diary.")],
    [docIds.shared, { ...docOf("Jonah's plan", null, "Jonah's words."), isJonahs: true }],
  ]);
  const state = {
    isSupported: true,
    isBoardSupported: true,
    isSlidesSupported: true,
    isSheetsSupported: true,
    isPersonalSupported: true,
    spaces: [
      { id: spaceIds.launch, name: "Launch", role: "edit" as Role },
      { id: spaceIds.research, name: "Research", role: "edit" as Role },
    ],
    /** What the server does with the next edits; `lost` makes one and never answers. */
    next: [] as Array<SpaceWriteFailed | "lost">,
    hold: undefined as Promise<void> | undefined,
    /** Runs whenever the Spaces are read, before the answer. */
    onSpaces: undefined as Effect.Effect<void> | undefined,
    readsFail: undefined as "unreachable" | "signed_out" | undefined,
    /** The server can't say what became of a call. */
    checksFail: false,
    /** Whether the doc's room can tell who changed something. */
    knowsEditors: true,
  };
  const tries: Array<{
    readonly docId: string;
    readonly request: AgentRequest;
  }> = [];
  const docAnswers = new Map<string, DocAgentEditAnswer>();
  const boardAnswers = new Map<string, BoardAgentEditAnswer>();
  const deckAnswers = new Map<string, DeckAgentEditAnswer>();
  const workbookAnswers = new Map<string, WorkbookAgentEditAnswer>();
  const shown: Array<Parameters<StudioNotices["Service"]["show"]>[1]> = [];

  const spaceOf = (doc: WorldDoc | undefined) => state.spaces.find(({ id }) => id === doc?.spaceId);
  /** What the person may do with one of a Space, or of nobody else's Personal. */
  const roleFor = (doc: WorldDoc | undefined): Role | undefined =>
    doc?.spaceId === null ? (doc.isJonahs === true ? undefined : "edit") : spaceOf(doc)?.role;
  /** What the person has: their own docs, one shared with them, and those of the Spaces they are in. */
  const listed = () =>
    [...docs].flatMap(([id, doc]) => {
      const role = doc.isJonahs === true ? "edit" : roleFor(doc);
      const { kind, spaceId } = doc;
      const isOwner = doc.isJonahs !== true;
      return role === undefined ? [] : [fakeDoc(id, doc.title, { kind, spaceId, role, isOwner })];
    });
  const reading = <A>(read: () => A | undefined) =>
    Effect.suspend(() => {
      if (state.readsFail !== undefined) {
        return Effect.fail(new WorkspaceReadFailed({ reason: state.readsFail }));
      }
      const found = read();
      return found === undefined
        ? Effect.fail(new WorkspaceReadFailed({ reason: "not_found" }))
        : Effect.succeed(found);
    });
  const workspace: StudioWorkspaceService = {
    ...noStudioWorkspace,
    spaces: () =>
      Effect.suspend(() => state.onSpaces ?? Effect.void).pipe(
        Effect.andThen(
          reading(() =>
            decodeSpaces({
              _tag: "SpaceList",
              spaces: state.spaces.map(({ id, name, role }) =>
                fakeSpaceSummary(id, name, { role }),
              ),
              ...(state.isSupported ? { agentDocEditsSupported: true } : {}),
              ...(state.isBoardSupported ? { agentBoardEditsSupported: true } : {}),
              ...(state.isSlidesSupported ? { agentSlidesEditsSupported: true } : {}),
              ...(state.isSheetsSupported ? { agentSheetsEditsSupported: true } : {}),
              ...(state.isPersonalSupported ? { agentPersonalEditsSupported: true } : {}),
            }),
          ),
        ),
      ),
    docs: () => reading(() => decodeDocs({ _tag: "DocList", docs: listed(), folders: [] })),
    doc: (_scope, docId) =>
      reading(() => {
        const found = listed().find(({ id }) => id === docId);
        return found === undefined
          ? undefined
          : decodeDetails({
              ...found,
              _tag: "DocDetails",
              ownerImage: null,
              entries: [],
              publicLink: null,
            });
      }),
    docState: (_scope, docId) =>
      reading(() =>
        listed().some(({ id }) => id === docId) ? docs.get(docId)?.update : undefined,
      ),
  };

  const apply = (docId: string, request: EditDocWithAgentRequest): DocAgentEditAnswer => {
    const doc = docs.get(docId)!;
    const answer = applyStudioDocOps(
      { title: doc.title, update: doc.update },
      request.ops,
      {
        title: request.seen.title,
        blocks: new Map(request.seen.blocks.map(({ id, mark }) => [id, mark])),
      },
      { isInSpace: true },
    );
    if (!answer.ok) {
      return {
        _tag: "DocAgentEditRefused",
        problems: answer.problems,
        blocks: answer.blocks,
        changedBy: state.knowsEditors ? [jonah] : [],
      };
    }
    const { changes } = answer;
    docs.set(docId, { ...doc, title: answer.doc.title, update: answer.doc.update });
    return {
      _tag: "DocAgentEdited",
      runId: changes.blocks.length === 0 && changes.title === null ? null : uuid(900),
      title: answer.doc.title,
      written: writtenDocBlocks(changes),
      leftOut: answer.leftOut,
      lostComments: answer.lostCommentIds.length,
    };
  };

  /** What a call changed, merged into the doc as it is then. */
  const change = (
    docId: string,
    answer: SpaceBoardOpsAnswer | SpaceOpsAnswer<SpaceDeckChanges | SpaceWorkbookChanges>,
  ) => {
    if (!answer.ok) throw new Error(JSON.stringify(answer.problems));
    const doc = docs.get(docId)!;
    docs.set(docId, {
      ...doc,
      title: answer.changes.title?.after ?? doc.title,
      update: answer.change === null ? doc.update : mergeUpdates([doc.update, answer.change]),
    });
  };
  const refusedFor = (problems: Extract<SpaceBoardOpsAnswer, { ok: false }>["problems"]) => {
    const isChanged = problems.some(({ changedIds }) => changedIds !== undefined);
    return {
      _tag: "DocAgentEditRefused" as const,
      problems,
      blocks: [],
      changedBy: state.knowsEditors && isChanged ? [jonah] : [],
    };
  };
  const applyDeck = (docId: string, request: EditDeckWithAgentRequest): DeckAgentEditAnswer => {
    const answer = applySpaceDeckOps(docs.get(docId)!, request, seenOf(request));
    if (!answer.ok) return refusedFor(answer.problems);
    change(docId, answer);
    const { ids, written } = answer.changes;
    return {
      _tag: "DeckAgentEdited",
      runId: isEmptySpaceDeckChange(answer.changes) ? null : uuid(900),
      title: docs.get(docId)!.title,
      ids,
      written,
    };
  };
  const applyWorkbook = (
    docId: string,
    request: EditWorkbookWithAgentRequest,
  ): WorkbookAgentEditAnswer => {
    const answer = applySpaceWorkbookOps(docs.get(docId)!, request, seenOf(request));
    if (!answer.ok) return refusedFor(answer.problems);
    change(docId, answer);
    const { ids, written } = answer.changes;
    return {
      _tag: "WorkbookAgentEdited",
      runId: isEmptySpaceWorkbookChange(answer.changes) ? null : uuid(900),
      title: docs.get(docId)!.title,
      ids,
      written,
    };
  };
  const applyBoard = (docId: string, request: EditBoardWithAgentRequest): BoardAgentEditAnswer => {
    const answer = applySpaceBoardOps(docs.get(docId)!, request, {
      title: request.seen.title,
      items: new Map(request.seen.items.map(({ id, mark }) => [id, mark])),
    });
    if (!answer.ok) return refusedFor(answer.problems);
    change(docId, answer);
    const { ids, written } = answer.changes;
    return {
      _tag: "BoardAgentEdited",
      runId: isEmptySpaceBoardChange(answer.changes) ? null : uuid(900),
      title: docs.get(docId)!.title,
      ids,
      written,
    };
  };

  /** One call to the server, which does it once, and may lose its answer. */
  const once = <Answer>(
    answered: Map<string, Answer>,
    docId: string,
    request: AgentRequest,
    make: () => Answer,
  ) =>
    Effect.gen(function* () {
      tries.push({ docId, request });
      if (state.hold !== undefined) yield* Effect.promise(() => state.hold!);
      const next = state.next.shift();
      if (next instanceof SpaceWriteFailed) return yield* next;
      const role = roleFor(docs.get(docId));
      if (role === undefined) return yield* new SpaceWriteFailed({ reason: "not_found" });
      if (role !== "edit") return yield* new SpaceWriteFailed({ reason: "view_only" });
      // What the server does first of all, for a call it has not done.
      if (!answered.has(request.callId) && docs.get(docId)?.spaceId !== request.spaceId) {
        return yield* new SpaceWriteFailed({ reason: "place_changed" });
      }
      const answer = answered.get(request.callId) ?? make();
      answered.set(request.callId, answer);
      if (next === "lost") return yield* new SpaceWriteFailed({ reason: "unknown" });
      return answer;
    });
  const writing: StudioSpaceWriting["Service"] = {
    edit: (_scope, docId, request) => once(docAnswers, docId, request, () => apply(docId, request)),
    editBoard: (_scope, docId, request) =>
      once(boardAnswers, docId, request, () => applyBoard(docId, request)),
    editDeck: (_scope, docId, request) =>
      once(deckAnswers, docId, request, () => applyDeck(docId, request)),
    editWorkbook: (_scope, docId, request) =>
      once(workbookAnswers, docId, request, () => applyWorkbook(docId, request)),
    callState: (_scope, docId, callId) =>
      Effect.suspend(() => {
        if (state.checksFail) return Effect.fail(new SpaceWriteFailed({ reason: "unknown" }));
        if (roleFor(docs.get(docId)) === undefined) {
          return Effect.fail(new SpaceWriteFailed({ reason: "not_found" }));
        }
        const answer = [docAnswers, boardAnswers, deckAnswers, workbookAnswers]
          .map((answers) => answers.get(callId))
          .find((each) => each !== undefined);
        return Effect.succeed(
          answer === undefined || "problems" in answer ? ("never" as const) : ("applied" as const),
        );
      }),
  };

  const itemsOf = (docId: string) => readSpaceBoard(docs.get(docId)!.update).items;
  const textOf = (docId: string) => renderDocMarkdownFromUpdate(docs.get(docId)!.update).trim();
  return {
    state,
    docs,
    workspace,
    writing,
    notices: {
      show: (_scope, notice) => Effect.sync(() => void shown.push(notice)),
    } satisfies StudioNotices["Service"],
    /** Every try to edit that reached the server. */
    tries,
    shown,
    textOf,
    /** What the notes on a board say, by their ids. */
    notesOn: (docId: string): Readonly<Record<string, unknown>> =>
      Object.fromEntries(
        itemsOf(docId).flatMap((item) =>
          item["type"] === "sticky" ? [[item.id, item["text"]]] : [],
        ),
      ),
    /** Jonah, who knows the board as it is, changes it. */
    jonahDraws: (docId: string, boardOps: ReadonlyArray<Readonly<Record<string, unknown>>>) => {
      const items = new Map(itemsOf(docId).map((item) => [item.id, studioBoardItemMark(item)]));
      change(docId, applySpaceBoardOps(docs.get(docId)!, { boardOps }, { title: null, items }));
    },
    /** The words of a deck's texts, by their ids. */
    wordsOn: (docId: string): Readonly<Record<string, string>> =>
      Object.fromEntries(
        readSpaceDeck(docs.get(docId)!.update).deck.slides.flatMap(({ elements }) =>
          elements.flatMap((each) =>
            each.kind === "text"
              ? [
                  [
                    each.id,
                    each.paragraphs.flatMap(({ runs }) => runs.map((run) => run.text)).join("\n"),
                  ],
                ]
              : [],
          ),
        ),
      ),
    /** What was typed in a workbook's cells, by sheet and address. */
    cellsOf: (docId: string): Readonly<Record<string, string>> =>
      Object.fromEntries(
        readSpaceWorkbook(docs.get(docId)!.update).workbook.sheets.flatMap(({ sheetId, cells }) =>
          Object.entries(cells).map(([at, { input }]) => [`${sheetId}!${at}`, input]),
        ),
      ),
    /** Jonah, who knows the deck or the workbook as it is, changes it. */
    jonahChanges: (docId: string, ops: ReadonlyArray<Op>) => {
      const doc = docs.get(docId)!;
      if (doc.kind === "slides") {
        const parts = spaceDeckPage(readSpaceDeck(doc.update)).marks;
        change(docId, applySpaceDeckOps(doc, { slideOps: ops }, { title: null, parts }));
        return;
      }
      const read = readSpaceWorkbook(doc.update);
      const parts = new Map(
        read.workbook.sheets.flatMap(({ sheetId: sheet }) => {
          const { pageCount } = spaceWorkbookPage(read, { sheet });
          return Array.from({ length: pageCount }, (_, at) => [
            ...spaceWorkbookPage(read, { sheet, page: at + 1 }).marks,
          ]).flat();
        }),
      );
      change(docId, applySpaceWorkbookOps(doc, { sheetOps: ops }, { title: null, parts }));
    },
    rename: (docId: string, title: string) => {
      docs.set(docId, { ...docs.get(docId)!, title });
    },
    moveTo: (docId: string, spaceId: string | null) => {
      docs.set(docId, { ...docs.get(docId)!, spaceId });
    },
    /** Jonah writes `markdown` in place of the block that starts with `start`. */
    jonahEdits: (docId: string, start: string, markdown: string) => {
      const doc = docs.get(docId)!;
      const { blocks } = readStudioDocBlocks({ title: doc.title, update: doc.update });
      const block = blocks.find((each) => each.markdown.startsWith(start))!;
      const answer = applyStudioDocOps(
        { title: doc.title, update: doc.update },
        [{ op: "replace_blocks", blocks: [block.id], markdown }],
        { title: doc.title, blocks: new Map([[block.id, block.mark!]]) },
      );
      if (!answer.ok) throw new Error(JSON.stringify(answer.problems));
      docs.set(docId, { ...doc, update: answer.doc.update });
    },
    setRole: (spaceId: string, role: Role | null) => {
      state.spaces =
        role === null
          ? state.spaces.filter(({ id }) => id !== spaceId)
          : state.spaces.map((space) => (space.id === spaceId ? { ...space, role } : space));
    },
  };
};
export type SpaceWorld = ReturnType<typeof makeSpaceWorld>;
