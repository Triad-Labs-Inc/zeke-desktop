import { renderDocMarkdownFromUpdate } from "@zeke/doc-format/docMarkdown";
import { markdownToDoc } from "@zeke/doc-format/markdown";
import {
  applyStudioDocOps,
  readStudioDocBlocks,
  writtenDocBlocks,
} from "@zeke/doc-format/studioDocAgents";
import {
  type DocAgentEditAnswer,
  DocAgentRun,
  DocDetails,
  DocList,
  type EditDocWithAgentRequest,
  SpaceList,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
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

/** Spaces whose docs agents change, in memory, with the person as `acct-a`. */

export const spaceIds = { launch: uuid(31), research: uuid(32) } as const;
export const docIds = {
  plan: uuid(41),
  notes: uuid(42),
  findings: uuid(43),
  board: uuid(44),
  mine: uuid(45),
} as const;

const at = "2026-12-28T10:00:00.000Z";
const jonah = { userId: "jonah", name: "Jonah Reyes" };

type Role = "view" | "comment" | "edit";
interface WorldDoc {
  title: string;
  kind: "doc" | "whiteboard" | "slides" | "sheets";
  spaceId: string | null;
  update: Uint8Array;
}

const docOf = (title: string, spaceId: string | null, markdown = ""): WorldDoc => ({
  title,
  kind: "doc",
  spaceId,
  update: markdownToDoc(markdown)!.update,
});

const decodeSpaces = Schema.decodeUnknownSync(SpaceList);
const decodeDocs = Schema.decodeUnknownSync(DocList);
const decodeDetails = Schema.decodeUnknownSync(DocDetails);
const decodeRun = Schema.decodeUnknownSync(DocAgentRun);

export const makeSpaceWorld = () => {
  const docs = new Map<string, WorldDoc>([
    [
      docIds.plan,
      docOf("Launch plan", spaceIds.launch, "Ship on Monday.\n\nTell the team.\n\nCelebrate."),
    ],
    [docIds.notes, docOf("Notes", spaceIds.launch, "Nothing yet.")],
    [docIds.findings, docOf("Findings", spaceIds.research, "People like it.")],
    [docIds.board, { ...docOf("Board", spaceIds.launch), kind: "whiteboard" }],
    [docIds.mine, docOf("Mine", null, "Private words.")],
  ]);
  const state = {
    isSupported: true,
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
    runsFail: false,
    /** Whether the doc's room can tell who changed something. */
    knowsEditors: true,
  };
  const tries: Array<{ readonly docId: string; readonly request: EditDocWithAgentRequest }> = [];
  const answered = new Map<string, DocAgentEditAnswer>();
  const shown: Array<Parameters<StudioNotices["Service"]["show"]>[1]> = [];

  const spaceOf = (doc: WorldDoc | undefined) => state.spaces.find(({ id }) => id === doc?.spaceId);
  /** What the person has: their own doc, and those of the Spaces they are in. */
  const listed = () =>
    [...docs].flatMap(([id, doc]) => {
      const role = doc.spaceId === null ? "edit" : spaceOf(doc)?.role;
      return role === undefined
        ? []
        : [fakeDoc(id, doc.title, { kind: doc.kind, spaceId: doc.spaceId, role })];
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
    const answer = applyStudioDocOps({ title: doc.title, update: doc.update }, request.ops, {
      title: request.seen.title,
      blocks: new Map(request.seen.blocks.map(({ id, mark }) => [id, mark])),
    });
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

  const writing: StudioSpaceWriting["Service"] = {
    edit: (_scope, docId, request) =>
      Effect.gen(function* () {
        tries.push({ docId, request });
        if (state.hold !== undefined) yield* Effect.promise(() => state.hold!);
        const next = state.next.shift();
        if (next instanceof SpaceWriteFailed) return yield* next;
        const role = spaceOf(docs.get(docId))?.role;
        if (role === undefined) return yield* new SpaceWriteFailed({ reason: "not_found" });
        if (role !== "edit") return yield* new SpaceWriteFailed({ reason: "view_only" });
        const answer = answered.get(request.callId) ?? apply(docId, request);
        answered.set(request.callId, answer);
        if (next === "lost") return yield* new SpaceWriteFailed({ reason: "unknown" });
        return answer;
      }),
    runs: (_scope, docId) =>
      Effect.suspend(() =>
        state.runsFail
          ? Effect.fail(new SpaceWriteFailed({ reason: "unknown" }))
          : Effect.succeed(
              tries
                .filter(
                  (each) =>
                    each.docId === docId &&
                    answered.get(each.request.callId)?.["_tag"] === "DocAgentEdited",
                )
                .map(({ request }, index) =>
                  decodeRun({
                    _tag: "DocAgentRun",
                    id: uuid(900 + index),
                    runKey: request.runKey,
                    agent: request.agent,
                    person: { userId: "acct-a", name: "Ada" },
                    summary: {
                      added: 0,
                      changed: 1,
                      moved: 0,
                      removed: 0,
                      noun: "paragraph",
                      renamed: false,
                    },
                    changedAt: at,
                    undone: null,
                  }),
                ),
            ),
      ),
  };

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
