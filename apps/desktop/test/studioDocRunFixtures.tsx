import { mergeDocStates } from "@zeke/doc-format/docMerge";
import { markdownToDoc } from "@zeke/doc-format/markdown";
import {
  applyStudioDocOps,
  readStudioDocBlocks,
  renameStudioDocChanges,
  shownStudioDocChanges,
  type StudioDocChanges,
} from "@zeke/doc-format/studioDocAgents";
import type {
  StudioDocumentEnvelope,
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioProvider,
  StudioRun,
} from "@zeke/shared";
import { studioDocBodyOf } from "@zeke/shared/studioDocs";
import type { DocCallTrace } from "../src/main/studio/store/StudioStore.ts";
import {
  docMakerOf,
  docRunOf,
  docTraceOf,
  takeBackDocRun,
} from "../src/main/studio/studioDocRuns.ts";
import { base64ToBytes, bytesToBase64 } from "../src/renderer/lib/studioDocEditing.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioDocUndone,
  StudioLibraryFileDocPreviewPayload,
  StudioZekeApi,
} from "../src/studioIpc.ts";
import { fakeRun } from "./studioThreadFixtures.ts";

/**
 * One private doc with agents at work on it, for the window's tests: what
 * they change goes through the doc's own code, and what the window is told of
 * it through Main's, with only the store left out.
 */

export const docScope = { accountId: "ada-id", workspaceId: "w-engine" } as const;
export const docFileId = "doc-1";

interface FakeDocRun {
  run: StudioRun;
  readonly calls: Array<StudioDocChanges>;
  undone: StudioDocUndone | null;
  isClosed: boolean;
}

const begin = (runId: string, chatId: string, provider: StudioProvider): StudioRun => {
  const run = fakeRun(chatId);
  return { ...run, runId, target: { ...run.target, provider } };
};

const isAtWork = ({ status }: StudioRun) => status !== "completed";

export const fakeAgentDoc = (markdown: string, title = "Plan") => {
  const now = new Date().toISOString();
  let doc = { title, update: markdownToDoc(markdown)!.update };
  let versionNumber = 1;
  let maker: StudioRun | null = null;
  const runs = new Map<string, FakeDocRun>();
  const traces: Array<DocCallTrace> = [];

  const file = (): StudioLibraryFile => ({
    fileId: docFileId,
    sourceChatId: null,
    projectId: null,
    sourceChatTitle: null,
    origin: "generated",
    relativePath: `${title}.doc.json`,
    storagePath: "x",
    originalPath: null,
    displayName: `${doc.title}.doc.json`,
    mimeType: "application/json",
    sizeBytes: 512,
    latestVersionId: `v${versionNumber}`,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  });
  const version = (): StudioLibraryFileVersion => ({
    versionId: `v${versionNumber}`,
    fileId: docFileId,
    versionNumber,
    runId: null,
    snapshotPath: "x",
    sha256: `sha-${versionNumber}`,
    sizeBytes: 512,
    pinned: false,
    createdAt: now,
  });
  const body = () => ({ snapshot: bytesToBase64(doc.update), formatVersion: 3 });
  const document = (): StudioDocumentEnvelope => ({
    schemaVersion: 1,
    kind: "doc",
    docId: docFileId,
    title: doc.title,
    elements: [],
    assets: [],
    charts: [],
    metadata: {},
    body: body(),
  });
  const preview = (): StudioLibraryFileDocPreviewPayload => ({
    kind: "doc",
    fileId: docFileId,
    versionId: `v${versionNumber}`,
    versionNumber,
    isLatest: true,
    displayName: file().displayName,
    relativePath: file().relativePath,
    mimeType: "application/json",
    sizeBytes: 512,
    bytes: new Uint8Array(0),
    file: file(),
    version: version(),
    title: doc.title,
    body: body(),
    assets: [],
    resolvedAssets: {},
  });
  const save = (update: Uint8Array, nextTitle = doc.title) => {
    doc = { title: nextTitle, update: mergeDocStates(doc.update, update).state };
    versionNumber += 1;
  };
  /** The newest change first. */
  const listed = () => [...runs.values()].toReversed();

  const handlers: Partial<StudioZekeApi> = {
    listStudioLibraryFiles: async () => ({ ok: true, data: [file()] }),
    readStudioLibraryFilePreview: async () => ({ ok: true, data: preview() }),
    patchStudioDocument: async ({ ops }) => {
      const previousVersionNumber = versionNumber;
      for (const op of ops) {
        if (op.op === "merge_body") save(base64ToBytes(studioDocBodyOf(op.body)!.snapshot));
        if (op.op === "set_title") doc = { ...doc, title: op.title };
      }
      return {
        ok: true,
        data: { file: file(), version: version(), document: document(), previousVersionNumber },
      };
    },
    listStudioDocRuns: async () => ({
      ok: true,
      data: [
        ...(maker === null ? [] : [docMakerOf(maker)]),
        ...listed().map(({ run, calls, undone, isClosed }) =>
          docRunOf({
            run,
            isActive: isAtWork(run),
            summary: shownStudioDocChanges(calls).summary,
            marks: undone !== null || isClosed ? [] : shownStudioDocChanges(calls).marks,
            limit: null,
            undone,
            isClosed,
          }),
        ),
      ],
    }),
    undoStudioDocRun: async ({ runId }) => {
      const held = runs.get(runId)!;
      const {
        change,
        title: nextTitle,
        undone,
        renamed,
        places,
      } = takeBackDocRun(
        doc,
        { runId, calls: held.calls },
        traces,
        [...runs.values()].flatMap((other) => (other === held ? [] : [other.calls])),
      );
      save(change, nextTitle);
      for (const other of runs.values()) {
        other.calls.splice(0, Infinity, ...renameStudioDocChanges(other.calls, renamed, places));
      }
      Object.assign(held, { undone, isClosed: false });
      return { ok: true, data: undone };
    },
    closeStudioDocRun: async ({ runId }) => {
      runs.get(runId)!.isClosed = true;
      return { ok: true, data: null };
    },
  };

  const showActive = () => {
    const working = [...runs.values()].map(({ run }) => run);
    studioStore.setState({
      activeRuns: [...working, ...(maker === null ? [] : [maker])].filter(isAtWork),
    });
  };

  return {
    handlers,
    file,
    markdown: () => readStudioDocBlocks(doc).blocks.map((block) => block.markdown),
    version: () => versionNumber,
    /** Saves the doc as it is once more: a new version. */
    save: () => save(doc.update),
    /** Starts a run in `chatId`; it shows once it changed something. */
    agent: (runId: string, chatId = "chat-1", provider: StudioProvider = "claude-code") => {
      const held = {
        run: begin(runId, chatId, provider),
        calls: [],
        undone: null,
        isClosed: false,
      };
      return {
        /** Applies operations that name each block by words it holds. */
        change: (make: (idOf: (words: string) => string) => ReadonlyArray<unknown>) => {
          const { blocks } = readStudioDocBlocks(doc);
          const seen = {
            title: doc.title,
            blocks: new Map(blocks.map(({ id, mark }) => [id, mark!])),
          };
          const ops = make((words) => blocks.find((each) => each.markdown.includes(words))!.id);
          const answer = applyStudioDocOps(doc, ops, seen);
          if (!answer.ok) throw new Error(answer.problems[0]?.message);
          save(answer.change, answer.doc.title);
          const known = runs.get(runId) ?? held;
          known.calls.push(answer.changes);
          traces.push({ runId, steps: docTraceOf(answer.changes) });
          runs.delete(runId);
          runs.set(runId, known);
          showActive();
        },
        /** Stops to ask the person for permission, or goes on. */
        setWaiting: (isWaiting: boolean) => {
          const known = runs.get(runId)!;
          known.run = { ...known.run, status: isWaiting ? "waiting_approval" : "running" };
          showActive();
        },
        finish: () => {
          const known = runs.get(runId) ?? held;
          known.run = { ...known.run, status: "completed" };
          showActive();
        },
      };
    },
    /** Says that `chatId`'s run made the doc and still works on it, or that it ended. */
    setMaker: (chatId: string | null) => {
      maker = chatId === null ? null : begin("maker", chatId, "claude-code");
      showActive();
    },
    /** The person's next message in that thread. */
    wroteAgain: (runId: string) => {
      runs.get(runId)!.isClosed = true;
      studioStore.setState({ activeRuns: [fakeRun("chat-1")] });
    },
    /** The app hears of the version just saved, as from Main's notice of it. */
    hear: () => studioStore.getState().actions.refreshLivePreview(docFileId),
  };
};
