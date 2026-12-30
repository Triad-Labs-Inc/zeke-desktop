import type { DocsViewEncoded, SpacesViewEncoded } from "@zeke/shared";
import { type Ordered, type OrderedRef, placeAfter } from "@zeke/shared/docOrder";
import * as Y from "yjs";
import type {
  DocLocalPlace,
  DocCommentEncoded,
  DocCommentsChangedEvent,
  DocDetailsEncoded,
  DocEncoded,
  DocFolderEncoded,
  DocLinkPreviewEncoded,
  DocOpenAnswer,
  DocSessionEvent,
  DocSessionState,
  DocShareSlackPerson,
  DocsAnswer,
  DocsZekeApi,
  DocAgentRunDetailEncoded,
  DocVersionDetailEncoded,
  PickedDocImage,
  WorkspacePublicDocLinksEncoded,
} from "../src/docsIpc.ts";
import type { StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import type {
  WorkbookCalcAnswer,
  WorkbookExportAnswer,
  WorkbookExportRequest,
  WorkbookZekeApi,
} from "../src/workbookIpc.ts";
import type {
  DeckExportAnswer,
  DeckExportRequest,
  DeckPicturesRequest,
  DeckZekeApi,
} from "../src/deckIpc.ts";
import type { DocDownloadAnswer, DocFileZekeApi } from "../src/docFileIpc.ts";

/**
 * Docs' part of the fake `window.zeke` (`stubZeke`): a small in-memory
 * server over `docs` (none by default). Each action records itself in
 * `docCalls`, changes the list as the main process would, and pushes the
 * new view to the window. `openDoc` opens a session (`s-1`, `s-2`, …)
 * with an empty doc and the state `openState` builds (the listed role,
 * live and synced, by default), or answers `openDocAnswer`; `docUpdates`
 * records what the window sends, `closedSessions` what it closes, and
 * `pushDocSessionEvent` reaches its listeners as main would. Comments
 * live in `comments` (each names its doc): the comment calls read and
 * change them as the server would (a viewer is refused), and
 * `pushDocCommentsChanged` tells the window as main would. Kept versions
 * live in `versions` (each names its doc, newest first): the calls answer
 * whoever asks (the window offers History to editors only), and copying
 * one adds a new Private doc of the person's own to the list. `holdVersionReads` keeps each read out
 * until the test releases it, and `failVersions` makes a call refuse.
 * The workspace's public links (Settings › Docs) live in `publicLinks`
 * (on, with none, by default): turning them off empties the list and
 * makes turning a doc's link on refuse as the server does, and
 * `failPublicLinks` makes every Settings call refuse. A doc's images and
 * link previews: uploads answer a new image id each (`uploadImageId`),
 * the picker answers `pickedImages`, saving and copying answer done, the
 * doc's previews are `linkPreviews` (`setLinkPreviews` changes them), and
 * resolving answers the page `resolvable` has for the link, or `null`.
 * Arranging (`arrangeDoc`, `arrangeDocFolder`, `moveDoc`,
 * `setDocSpaceFolder`) places items as the server does (`placeAfter`), once
 * `arrangeWaitsFor` settles, or answers what `arrangeAnswer` returns then.
 * A Space workbook's calculation answers `calculateWorkbook`'s, or the
 * workbook as it is.
 */

export type DocsCall =
  | Exclude<
      keyof DocsZekeApi,
      | "docs"
      | "onDocsChanged"
      | "onDocSessionEvent"
      | "onDocCommentsChanged"
      | "onDocAgentRunsChanged"
    >
  | keyof WorkbookZekeApi
  | keyof DeckZekeApi
  | keyof DocFileZekeApi;

export interface DocsCallRecord {
  readonly name: DocsCall;
  readonly args: ReadonlyArray<unknown>;
}

/** What main calls a new document until someone renames it (`newSpaceDocs.ts`). */
const untitled = {
  doc: "Untitled doc",
  sheets: "Untitled sheet",
  slides: "Untitled deck",
  whiteboard: "Untitled whiteboard",
} as const;

export interface FakeDocsOptions {
  readonly docs?: DocsViewEncoded;
  /** What `moveDocToSpace` and `makeDocPrivate` answer instead of moving the doc. */
  readonly placeAnswer?: DocsAnswer<DocDetailsEncoded>;
  /** What `createDoc` answers, at once or later, instead of making a document in Personal. */
  readonly createDocAnswer?:
    Awaited<ReturnType<DocsZekeApi["createDoc"]>> | ReturnType<DocsZekeApi["createDoc"]>;
  /** What `createSpaceDoc` answers instead of making a doc in the Space. */
  readonly createSpaceDocAnswer?: Awaited<ReturnType<DocsZekeApi["createSpaceDoc"]>>;
  /** What an arranging call answers instead of arranging, asked at each call; `undefined` arranges. */
  readonly arrangeAnswer?: () => { readonly status: "error"; readonly message: string } | undefined;
  /** Every arranging call answers only once this settles (a slow server). */
  readonly arrangeWaitsFor?: Promise<unknown>;
  /** The Spaces the window starts with: their folders are among their docs. */
  readonly spaces?: SpacesViewEncoded;
  /** The state a doc opens with; by default its listed role, live and synced. */
  readonly openState?: (base: DocSessionState) => DocSessionState;
  /** What `openDoc` answers instead of opening. */
  readonly openDocAnswer?: DocOpenAnswer;
  /** The copy a doc opens with (this computer's cache); an empty doc when left out. */
  readonly openDocSnapshot?: (docId: string) => Uint8Array | undefined;
  /**
   * What `calculateWorkbook` answers for the workbook it is given; by
   * default the workbook as it is, every input its own value.
   */
  readonly calculateWorkbook?: (
    workbook: StudioSheetsWorkbook,
  ) => Promise<WorkbookCalcAnswer> | WorkbookCalcAnswer;
  /** What `exportWorkbookCopy` answers; by default saved under the title. */
  readonly exportWorkbookCopy?: (
    request: WorkbookExportRequest,
  ) => Promise<WorkbookExportAnswer> | WorkbookExportAnswer;
  /** What `downloadDoc` answers; by default saved. */
  readonly downloadDoc?: DocDownloadAnswer;
  /** What `exportDeckCopy` answers; by default saved in Downloads under the title. */
  readonly exportDeckCopy?: (
    request: DeckExportRequest,
  ) => Promise<DeckExportAnswer> | DeckExportAnswer;
  /** The sentence `saveUnsentDocCopy` answers with its copy (pictures not kept); none by default. */
  readonly savedCopyNotice?: string;
  /** What `readDeckPictures` answers; by default a tiny PNG for each image asked. */
  readonly readDeckPictures?: (
    request: DeckPicturesRequest,
  ) => Awaited<ReturnType<DeckZekeApi["readDeckPictures"]>>;
  /**
   * The doc's details, for `getDocDetails` and every sharing call, which
   * are recorded; those calls are refused without it.
   */
  readonly details?: (docId: string) => DocDetailsEncoded;
  /** People only on Slack the share picker finds. */
  readonly shareSlackPeople?: ReadonlyArray<DocShareSlackPerson>;
  /** The comments on the server at the start, each naming its doc. */
  readonly comments?: ReadonlyArray<DocCommentEncoded>;
  /** What agents changed in every doc a test opens, as main answers it at each call. */
  readonly agentRuns?: () => ReadonlyArray<DocAgentRunDetailEncoded>;
  /** What undoing one answers, at once or later. */
  readonly undoAgentRun?: (
    runId: string,
  ) => ReturnType<DocsZekeApi["undoDocAgentRun"]> | DocsAnswer<DocAgentRunDetailEncoded>;
  /** The kept versions on the server, each naming its doc, newest first. */
  readonly versions?: ReadonlyArray<DocVersionDetailEncoded>;
  /** The workspace's public links switch and its docs with a link on, for Settings › Docs. */
  readonly publicLinks?: WorkspacePublicDocLinksEncoded;
  /** The images the system's picker hands back. */
  readonly pickedImages?: ReadonlyArray<PickedDocImage>;
  /** Every doc's listed link previews, by doc id. */
  readonly linkPreviews?: Readonly<Record<string, ReadonlyArray<DocLinkPreviewEncoded>>>;
  /** The page resolving each link answers; a link not here answers `null`. */
  readonly resolvable?: Readonly<Record<string, DocLinkPreviewEncoded>>;
}

/** A UUID for an image the fake server stored, from a small number. */
export const uploadImageId = (n: number) =>
  `50000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A ready preview of `url`, with an image and an icon, as the server lists one. */
export const fakeLinkPreview = (
  pageId: string,
  url: string,
  extra: Partial<DocLinkPreviewEncoded> = {},
): DocLinkPreviewEncoded => ({
  pageId,
  url,
  state: "ready",
  siteName: "Kestrel",
  title: "Kestrel Freight",
  description: "Freight across the bay.",
  hasImage: true,
  hasIcon: true,
  imageWidth: 1200,
  imageHeight: 630,
  ...extra,
});

/** A doc with its public link on, as Settings › Docs lists it. */
export const fakePublicLink = (
  docId: string,
  title: string,
  extra: Partial<WorkspacePublicDocLinksEncoded["links"][number]> = {},
): WorkspacePublicDocLinksEncoded["links"][number] => ({
  docId,
  title,
  enabledByUserId: "u-grace",
  enabledByName: "Grace Hopper",
  enabledAt: at,
  ...extra,
});

/** What the server says when a doc's link is turned on while the workspace has them off. */
export const publicLinksOffSentence = "Public links are turned off for this workspace.";

/** The version calls a test can make refuse with a sentence. */
export type VersionCall = "list" | "read" | "copy";

/** A version read the test holds: answer it when the test says. */
export interface HeldVersionRead {
  readonly versionId: string;
  readonly release: () => void;
}

export const emptyDocs: DocsViewEncoded = { _tag: "DocsView", workspace: null };

const at = "2026-12-11T10:00:00.000Z";

/** A doc as the list has it: the person's own Private one unless `extra` says otherwise. */
export const fakeDoc = (
  id: string,
  title: string,
  extra: Partial<DocEncoded> = {},
): DocEncoded => ({
  _tag: "Doc",
  id,
  title,
  ownerId: "u-ada",
  ownerName: "Ada Lovelace",
  isOwner: true,
  isShared: false,
  hasPublicLink: false,
  role: "edit",
  folderId: null,
  sharedChannelIds: [],
  sharedChannels: [],
  sharedPeople: [],
  formatVersion: 1,
  createdAt: at,
  updatedAt: at,
  editedAt: at,
  ...extra,
});

/** A folder of the person's own; with a `position`, from a server that keeps the order. */
export const fakeFolder = (
  id: string,
  name: string,
  position?: string | null,
): DocFolderEncoded => ({
  _tag: "DocFolder",
  id,
  name,
  ...(position === undefined ? {} : { position }),
  createdAt: at,
  updatedAt: at,
});

/** A UUID for a comment or reply, from a small number. */
export const commentUuid = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** An open comment by Grace on `docId`, with no replies unless `extra` says otherwise. */
export const fakeComment = (
  id: string,
  docId: string,
  extra: Partial<DocCommentEncoded> = {},
): DocCommentEncoded => ({
  _tag: "DocComment",
  id,
  docId,
  authorId: "u-grace",
  authorName: "Grace Hopper",
  authorImage: null,
  quote: "",
  body: "",
  mentionedUserIds: [],
  resolvedAt: null,
  resolvedByUserId: null,
  resolvedByName: null,
  createdAt: at,
  replies: [],
  ...extra,
});

/** A kept version of `docId` with `snapshot`, its whole Yjs state in base64. */
export const fakeVersion = (
  id: string,
  docId: string,
  versionNumber: number,
  snapshot: string,
  extra: Partial<DocVersionDetailEncoded> = {},
): DocVersionDetailEncoded => ({
  _tag: "DocVersionDetail",
  id,
  docId,
  versionNumber,
  title: "",
  formatVersion: 1,
  createdAt: at,
  snapshot,
  ...extra,
});

/** The docs view of one workspace. */
export const docsView = (
  accountId: string,
  workspaceId: string,
  docs: ReadonlyArray<DocEncoded>,
  folders: ReadonlyArray<DocFolderEncoded> = [],
  unsentDocIds: ReadonlyArray<string> = [],
): DocsViewEncoded => ({
  _tag: "DocsView",
  workspace: {
    accountId,
    workspaceId,
    docs,
    folders,
    status: "loaded",
    fromCache: false,
    reloading: false,
    error: null,
    unsentDocIds,
  },
});

/** The key and folder of a doc just put on top of a place; nothing for a list without the order. */
const onTop = (doc: DocEncoded, folder: Partial<DocEncoded>) =>
  doc.position === undefined ? {} : { position: null, ...folder };

/** The place a doc is in, as one string. */
const placeOf = (doc: Pick<DocEncoded, "spaceId" | "folderId" | "spaceFolderId"> | undefined) =>
  JSON.stringify([doc?.spaceId ?? null, doc?.folderId ?? null, doc?.spaceFolderId ?? null]);

const orderedOf =
  (kind: "doc" | "folder") =>
  ({ id, position, createdAt }: Ordered) => ({ kind, id, position, createdAt });

export function fakeDocsApi(options: FakeDocsOptions = {}) {
  let view = options.docs ?? emptyDocs;
  const listeners = new Set<(view: DocsViewEncoded) => void>();
  const sessionListeners = new Set<(event: DocSessionEvent) => void>();
  const docCalls: Array<DocsCallRecord> = [];
  const docUpdates: Array<{ readonly sessionId: string; readonly update: Uint8Array }> = [];
  const docCursors: Array<{ readonly sessionId: string; readonly place: DocLocalPlace }> = [];
  const closedSessions: Array<string> = [];
  const commentListeners = new Set<(event: DocCommentsChangedEvent) => void>();
  const agentRunListeners = new Set<(event: DocCommentsChangedEvent) => void>();
  let comments: ReadonlyArray<DocCommentEncoded> = options.comments ?? [];
  let commentsMade = 0;
  const versions: ReadonlyArray<DocVersionDetailEncoded> = options.versions ?? [];
  const failingVersionCalls = new Map<VersionCall, string>();
  let holdingVersionReads = false;
  const heldVersionReads: Array<HeldVersionRead> = [];
  let workspaceLinks: WorkspacePublicDocLinksEncoded = options.publicLinks ?? {
    _tag: "WorkspacePublicDocLinks",
    enabled: true,
    links: [],
  };
  let publicLinksFailure: string | null = null;
  let linkPreviews: Readonly<Record<string, ReadonlyArray<DocLinkPreviewEncoded>>> =
    options.linkPreviews ?? {};
  let uploads = 0;
  let created = 0;
  let sessions = 0;
  const refused = { status: "error", message: "Not in this test." } as const;

  const pushDocs = (next: DocsViewEncoded) => {
    view = next;
    for (const listener of listeners) listener(next);
  };
  const change = (
    edit: (
      docs: ReadonlyArray<DocEncoded>,
      folders: ReadonlyArray<DocFolderEncoded>,
    ) => {
      docs?: ReadonlyArray<DocEncoded>;
      folders?: ReadonlyArray<DocFolderEncoded>;
    },
  ) => {
    const workspace = view.workspace;
    if (workspace === null) return;
    const next = edit(workspace.docs, workspace.folders);
    pushDocs({
      ...view,
      workspace: {
        ...workspace,
        docs: next.docs ?? workspace.docs,
        folders: next.folders ?? workspace.folders,
      },
    });
  };
  const findDoc = (docId: string) => view.workspace?.docs.find((doc) => doc.id === docId);
  const record = (name: DocsCall, args: ReadonlyArray<unknown>) => docCalls.push({ name, args });
  const viewerRefusal = { status: "error", message: "You can't do that with this doc." } as const;
  const isViewer = (docId: string) => findDoc(docId)?.role === "view";
  const changeComment = (
    commentId: string,
    edit: (comment: DocCommentEncoded) => DocCommentEncoded,
  ): DocCommentEncoded | undefined => {
    let changed: DocCommentEncoded | undefined;
    comments = comments.map((comment) => {
      if (comment.id !== commentId) return comment;
      changed = edit(comment);
      return changed;
    });
    return changed;
  };
  // The public link each `setDocPublicLink` left, over what `options.details` says.
  const publicLinks = new Map<string, DocDetailsEncoded["publicLink"]>();
  let publicLinksMade = 0;
  const detailsAnswer = (docId: string) => {
    if (options.details === undefined) return refused;
    const details = options.details(docId);
    const publicLink = publicLinks.has(docId)
      ? (publicLinks.get(docId) ?? null)
      : details.publicLink;
    return {
      status: "done",
      value: { ...details, publicLink, hasPublicLink: publicLink !== null },
    } as const;
  };

  /** Puts a doc or an own folder after `after` in its place, as the server does; refused when it is not there. */
  const arrangeItem = (
    item: OrderedRef<"doc" | "folder">,
    after: OrderedRef<"doc" | "folder"> | null,
  ) => {
    const workspace = view.workspace;
    if (workspace === null) return false;
    const moving = item.kind === "doc" ? findDoc(item.id) : undefined;
    const isTop = (moving?.folderId ?? moving?.spaceFolderId ?? null) === null;
    const spaceId = moving?.spaceId ?? null;
    const folders =
      spaceId === null
        ? workspace.folders
        : (options.spaces?.workspace?.spaces.find((space) => space.id === spaceId)?.folders ?? []);
    const changes = placeAfter(
      [
        ...workspace.docs.filter((doc) => placeOf(doc) === placeOf(moving)).map(orderedOf("doc")),
        ...(isTop ? folders.map(orderedOf("folder")) : []),
      ],
      item,
      after,
    );
    if (changes === undefined) return false;
    const keys = new Map(changes.map((each) => [each.id, each.position]));
    const keyed = <Row extends { readonly id: string }>(row: Row): Row =>
      keys.has(row.id) ? { ...row, position: keys.get(row.id) } : row;
    change((docs, own) => ({ docs: docs.map(keyed), folders: own.map(keyed) }));
    return true;
  };
  const placeChanged = { status: "error", message: "The list changed in the meantime." } as const;
  /** One arranging call: its answer, or the refusal the test chose. */
  const arranging = async <A>(run: () => DocsAnswer<A>): Promise<DocsAnswer<A>> => {
    await options.arrangeWaitsFor;
    return options.arrangeAnswer?.() ?? run();
  };
  const docAnswer = (docId: string): DocsAnswer<DocEncoded> => {
    const doc = findDoc(docId);
    return doc === undefined ? refused : { status: "done", value: doc };
  };

  /** The doc moved into a Space or out of one: its access list and public link end. */
  const placed = (
    docId: string,
    place: {
      readonly spaceId: string | null;
      readonly isShared: boolean;
      readonly spaceFolderId?: string | null;
    },
  ): DocsAnswer<DocDetailsEncoded> => {
    const moved = (doc: DocEncoded): DocEncoded => ({
      ...doc,
      spaceId: place.spaceId,
      isShared: place.isShared,
      ...onTop(doc, { folderId: null, spaceFolderId: place.spaceFolderId ?? null }),
      hasPublicLink: false,
      sharedChannelIds: [],
      sharedChannels: [],
      sharedPeople: [],
    });
    change((docs) => ({ docs: docs.map((doc) => (doc.id === docId ? moved(doc) : doc)) }));
    const doc = findDoc(docId);
    return doc === undefined
      ? refused
      : {
          status: "done",
          value: { ...doc, _tag: "DocDetails", ownerImage: null, entries: [], publicLink: null },
        };
  };

  const publicLinksAnswer = (): DocsAnswer<WorkspacePublicDocLinksEncoded> =>
    publicLinksFailure === null
      ? { status: "done", value: workspaceLinks }
      : { status: "error", message: publicLinksFailure };

  const api: DocsZekeApi & WorkbookZekeApi & DeckZekeApi & DocFileZekeApi = {
    downloadDoc: (...args) => {
      record("downloadDoc", args);
      return Promise.resolve(
        options.downloadDoc ?? { status: "saved", fileName: `doc.${args[0].format}`, warnings: [] },
      );
    },
    docs: () => Promise.resolve(view),
    refreshDocs: (...args) => {
      record("refreshDocs", args);
      return Promise.resolve(view);
    },
    createDoc: (...args) => {
      record("createDoc", args);
      if (options.createDocAnswer !== undefined) {
        return Promise.resolve(options.createDocAnswer);
      }
      created += 1;
      const { title, folderId = null, kind = "doc" } = args[2];
      const doc = fakeDoc(`d-new-${created}`, title ?? (kind === "doc" ? "" : untitled[kind]), {
        folderId,
        ...(kind === "doc" ? {} : { kind }),
      });
      change((docs) => ({ docs: [doc, ...docs] }));
      return Promise.resolve({ status: "done", value: doc });
    },
    createSpaceDoc: (...args) => {
      record("createSpaceDoc", args);
      if (options.createSpaceDocAnswer !== undefined) {
        return Promise.resolve(options.createSpaceDocAnswer);
      }
      created += 1;
      const kind = args[3] ?? "doc";
      const doc = fakeDoc(`d-new-${created}`, untitled[kind], {
        spaceId: args[2],
        isShared: true,
        ...(kind === "doc" ? {} : { kind }),
        ...(args[4] === undefined || args[4] === null
          ? {}
          : { spaceFolderId: args[4], position: null }),
      });
      change((docs) => ({ docs: [doc, ...docs] }));
      return Promise.resolve({ status: "done", value: doc });
    },
    renameDoc: (...args) => {
      record("renameDoc", args);
      const [, , docId, title] = args;
      change((docs) => ({ docs: docs.map((doc) => (doc.id === docId ? { ...doc, title } : doc)) }));
      const doc = findDoc(docId);
      return Promise.resolve(doc === undefined ? refused : { status: "done", value: doc });
    },
    moveDoc: (...args) => {
      record("moveDoc", args);
      const [, , docId, folderId] = args;
      return arranging(() => {
        change((docs) => ({
          docs: docs.map((doc) =>
            doc.id === docId ? { ...doc, folderId, ...onTop(doc, {}) } : doc,
          ),
        }));
        return docAnswer(docId);
      });
    },
    setDocSpaceFolder: (...args) => {
      record("setDocSpaceFolder", args);
      const [, , docId, spaceFolderId, spaceId] = args;
      return arranging(() => {
        if (findDoc(docId)?.spaceId !== spaceId) return placeChanged;
        change((docs) => ({
          docs: docs.map((doc) =>
            doc.id === docId ? { ...doc, spaceFolderId, position: null } : doc,
          ),
        }));
        return docAnswer(docId);
      });
    },
    arrangeDoc: (...args) => {
      record("arrangeDoc", args);
      const [, , docId, after, place] = args;
      return arranging(() => {
        const doc = findDoc(docId);
        const isThere =
          (doc?.spaceId ?? null) === place.spaceId &&
          (doc?.folderId ?? doc?.spaceFolderId ?? null) === place.folderId;
        return isThere && arrangeItem({ kind: "doc", id: docId }, after)
          ? docAnswer(docId)
          : placeChanged;
      });
    },
    arrangeDocFolder: (...args) => {
      record("arrangeDocFolder", args);
      const [, , folderId, after] = args;
      return arranging(() => {
        if (!arrangeItem({ kind: "folder", id: folderId }, after)) return placeChanged;
        const folder = view.workspace?.folders.find((each) => each.id === folderId);
        return folder === undefined ? refused : { status: "done", value: folder };
      });
    },
    deleteDoc: (...args) => {
      record("deleteDoc", args);
      change((docs) => ({ docs: docs.filter((doc) => doc.id !== args[2]) }));
      return Promise.resolve({ status: "done", value: null });
    },
    createDocFolder: (...args) => {
      record("createDocFolder", args);
      created += 1;
      const folder = fakeFolder(`f-new-${created}`, args[2]);
      change((_docs, folders) => ({ folders: [...folders, folder] }));
      return Promise.resolve({ status: "done", value: folder });
    },
    renameDocFolder: (...args) => {
      record("renameDocFolder", args);
      const [, , folderId, name] = args;
      change((_docs, folders) => ({
        folders: folders.map((folder) => (folder.id === folderId ? { ...folder, name } : folder)),
      }));
      return Promise.resolve({ status: "done", value: fakeFolder(folderId, name) });
    },
    deleteDocFolder: (...args) => {
      record("deleteDocFolder", args);
      const folderId = args[2];
      change((docs, folders) => ({
        docs: docs.map((doc) => (doc.folderId === folderId ? { ...doc, folderId: null } : doc)),
        folders: folders.filter((folder) => folder.id !== folderId),
      }));
      return Promise.resolve({ status: "done", value: null });
    },
    getDocDetails: (...args) => Promise.resolve(detailsAnswer(args[2])),
    shareDoc: (...args) => {
      record("shareDoc", args);
      return Promise.resolve(detailsAnswer(args[2]));
    },
    unshareDoc: (...args) => {
      record("unshareDoc", args);
      return Promise.resolve(detailsAnswer(args[2]));
    },
    makeDocPrivate: (...args) => {
      record("makeDocPrivate", args);
      if (options.placeAnswer !== undefined) return Promise.resolve(options.placeAnswer);
      const docId = args[2];
      if ((findDoc(docId)?.spaceId ?? null) !== null) {
        // A Space doc goes back to its owner's Private docs, as main applies the answer.
        return Promise.resolve(placed(docId, { spaceId: null, isShared: false }));
      }
      return Promise.resolve(detailsAnswer(docId));
    },
    moveDocToSpace: (...args) => {
      record("moveDocToSpace", args);
      if (options.placeAnswer !== undefined) return Promise.resolve(options.placeAnswer);
      const [, , docId, spaceId, spaceFolderId = null] = args;
      return Promise.resolve(placed(docId, { spaceId, isShared: true, spaceFolderId }));
    },
    setDocPublicLink: (...args) => {
      record("setDocPublicLink", args);
      if (options.details === undefined) return Promise.resolve(refused);
      const [, , docId, enabled] = args;
      if (enabled && !workspaceLinks.enabled) {
        return Promise.resolve({ status: "error", message: publicLinksOffSentence });
      }
      publicLinksMade += 1;
      publicLinks.set(
        docId,
        enabled
          ? {
              url: `https://work.zeke.so/p/Jb7Qx2mK4tLink${publicLinksMade}`,
              enabledByUserId: "u-ada",
              enabledByName: "Ada Lovelace",
              enabledAt: at,
            }
          : null,
      );
      change((docs) => ({
        docs: docs.map((doc) => (doc.id === docId ? { ...doc, hasPublicLink: enabled } : doc)),
      }));
      return Promise.resolve(detailsAnswer(docId));
    },
    searchDocShareSlackPeople: (...args) => {
      record("searchDocShareSlackPeople", args);
      return Promise.resolve(options.shareSlackPeople ?? []);
    },
    openDoc: (...args) => {
      record("openDoc", args);
      if (options.openDocAnswer !== undefined) {
        return Promise.resolve(options.openDocAnswer);
      }
      const [accountId, workspaceId, docId] = args;
      sessions += 1;
      const role = findDoc(docId)?.role ?? "edit";
      const base: DocSessionState = {
        sessionId: `s-${sessions}`,
        accountId,
        workspaceId,
        docId,
        status: "live",
        role,
        canEdit: role === "edit",
        unsupportedFormat: false,
        synced: true,
        unsentCount: 0,
        unsentConflict: null,
        hasUnsentRescue: false,
        problem: null,
        sizeLimit: "under",
      };
      const state = options.openState?.(base) ?? base;
      return Promise.resolve({
        status: "opened",
        sessionId: state.sessionId,
        snapshot: options.openDocSnapshot?.(docId) ?? Y.encodeStateAsUpdate(new Y.Doc()),
        state,
      });
    },
    calculateWorkbook: (workbook) => {
      record("calculateWorkbook", [workbook]);
      return Promise.resolve(
        options.calculateWorkbook?.(workbook) ?? { status: "done", value: workbook },
      );
    },
    exportWorkbookCopy: (request) => {
      record("exportWorkbookCopy", [request]);
      return Promise.resolve(
        options.exportWorkbookCopy?.(request) ?? {
          status: "saved",
          fileName: `${request.title}.${request.format}`,
          warnings: [],
        },
      );
    },
    exportDeckCopy: (request) => {
      record("exportDeckCopy", [request]);
      return Promise.resolve(
        options.exportDeckCopy?.(request) ?? {
          status: "saved",
          exportId: `export-${request.format}`,
          fileName: `${request.title}.${request.format}`,
          folderName: "Downloads",
          warnings: [],
        },
      );
    },
    showDeckExport: (exportId) => {
      record("showDeckExport", [exportId]);
      return Promise.resolve(true);
    },
    readDeckPictures: (request) => {
      record("readDeckPictures", [request]);
      return Promise.resolve(
        options.readDeckPictures?.(request) ??
          Object.fromEntries(
            request.imageIds.map((imageId) => [
              imageId,
              { dataUrl: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png" },
            ]),
          ),
      );
    },
    closeDoc: (sessionId) => {
      closedSessions.push(sessionId);
      return Promise.resolve();
    },
    sendDocUpdate: (sessionId, update) => {
      docUpdates.push({ sessionId, update });
    },
    sendDocCursor: (sessionId, place) => {
      docCursors.push({ sessionId, place });
    },
    saveUnsentDocCopy: (...args) => {
      record("saveUnsentDocCopy", args);
      created += 1;
      // Of the same kind as the doc the edits are of, as main's copy is.
      const kind = view.workspace?.docs.find((each) => each.id === args[2])?.kind;
      const doc = fakeDoc(
        `d-copy-${created}`,
        `${args[3]} (copy)`,
        kind === undefined ? {} : { kind },
      );
      change((docs) => ({ docs: [doc, ...docs] }));
      return Promise.resolve({
        status: "done",
        value: { doc, notice: options.savedCopyNotice ?? null },
      });
    },
    discardUnsentDocUpdates: (...args) => {
      record("discardUnsentDocUpdates", args);
      return Promise.resolve({ status: "done", value: null });
    },
    listDocComments: (...args) => {
      record("listDocComments", args);
      const docId = args[2];
      if (isViewer(docId)) return Promise.resolve(viewerRefusal);
      return Promise.resolve({
        status: "done",
        value: {
          _tag: "DocCommentList",
          comments: comments.filter((comment) => comment.docId === docId),
        },
      });
    },
    createDocComment: (...args) => {
      record("createDocComment", args);
      const [accountId, , docId, input] = args;
      if (isViewer(docId)) return Promise.resolve(viewerRefusal);
      commentsMade += 1;
      const comment = fakeComment(commentUuid(commentsMade), docId, {
        authorId: accountId,
        authorName: "Ada Lovelace",
        quote: input.quote,
        body: input.body,
        mentionedUserIds: [...input.mentionedUserIds],
        targetBlockId: input.targetBlockId ?? null,
      });
      comments = [...comments, comment];
      return Promise.resolve({ status: "done", value: comment });
    },
    replyToDocComment: (...args) => {
      record("replyToDocComment", args);
      const [accountId, , docId, commentId, input] = args;
      if (isViewer(docId)) return Promise.resolve(viewerRefusal);
      commentsMade += 1;
      const reply = {
        _tag: "DocCommentReply",
        id: commentUuid(commentsMade),
        commentId,
        authorId: accountId,
        authorName: "Ada Lovelace",
        authorImage: null,
        body: input.body,
        mentionedUserIds: [...input.mentionedUserIds],
        createdAt: at,
      } as const;
      const changed = changeComment(commentId, (comment) => ({
        ...comment,
        replies: [...comment.replies, reply],
      }));
      return Promise.resolve(changed === undefined ? refused : { status: "done", value: reply });
    },
    setDocCommentResolved: (...args) => {
      record("setDocCommentResolved", args);
      const [accountId, , docId, commentId, resolved] = args;
      if (isViewer(docId)) return Promise.resolve(viewerRefusal);
      const changed = changeComment(commentId, (comment) => ({
        ...comment,
        resolvedAt: resolved ? at : null,
        resolvedByUserId: resolved ? accountId : null,
        resolvedByName: resolved ? "Ada Lovelace" : null,
      }));
      return Promise.resolve(changed === undefined ? refused : { status: "done", value: changed });
    },
    listDocAgentRuns: (...args) => {
      record("listDocAgentRuns", args);
      const runs = options.agentRuns?.().map(({ run }) => run) ?? [];
      return Promise.resolve({ status: "done", value: { _tag: "DocAgentRunList", runs } });
    },
    getDocAgentRun: (...args) => {
      record("getDocAgentRun", args);
      const found = options.agentRuns?.().find(({ run }) => run.id === args[3]);
      return Promise.resolve(found === undefined ? refused : { status: "done", value: found });
    },
    undoDocAgentRun: (...args) => {
      record("undoDocAgentRun", args);
      return Promise.resolve(options.undoAgentRun?.(args[3]) ?? refused);
    },
    listDocVersions: (...args) => {
      record("listDocVersions", args);
      const failure = failingVersionCalls.get("list");
      if (failure !== undefined) return Promise.resolve({ status: "error", message: failure });
      return Promise.resolve({
        status: "done",
        value: {
          _tag: "DocVersionList",
          versions: versions
            .filter((version) => version.docId === args[2])
            .map(({ snapshot: _snapshot, ...version }) => ({
              ...version,
              _tag: "DocVersionSummary",
            })),
        },
      });
    },
    getDocVersion: (...args) => {
      record("getDocVersion", args);
      const [, , docId, versionId] = args;
      const answer = (): DocsAnswer<DocVersionDetailEncoded> => {
        const failure = failingVersionCalls.get("read");
        if (failure !== undefined) return { status: "error", message: failure };
        const version = versions.find((each) => each.id === versionId && each.docId === docId);
        return version === undefined
          ? { status: "error", message: "This version is not available any more." }
          : { status: "done", value: version };
      };
      if (!holdingVersionReads) return Promise.resolve(answer());
      return new Promise((resolve) => {
        heldVersionReads.push({ versionId, release: () => resolve(answer()) });
      });
    },
    copyDocVersion: (...args) => {
      record("copyDocVersion", args);
      const [, , docId, versionId] = args;
      const failure = failingVersionCalls.get("copy");
      if (failure !== undefined) return Promise.resolve({ status: "error", message: failure });
      const version = versions.find((each) => each.id === versionId && each.docId === docId);
      if (version === undefined) return Promise.resolve(refused);
      created += 1;
      // A private copy of the same kind, of the person's own (as the server makes it).
      const kind = findDoc(docId)?.kind;
      const doc = fakeDoc(
        `d-version-copy-${created}`,
        `${version.title} (copy)`,
        kind === undefined ? {} : { kind },
      );
      change((docs) => ({ docs: [doc, ...docs] }));
      return Promise.resolve({ status: "done", value: doc });
    },
    listWorkspacePublicDocLinks: (...args) => {
      record("listWorkspacePublicDocLinks", args);
      return Promise.resolve(publicLinksAnswer());
    },
    setWorkspacePublicDocLinks: (...args) => {
      record("setWorkspacePublicDocLinks", args);
      if (publicLinksFailure !== null) return Promise.resolve(publicLinksAnswer());
      const enabled = args[2];
      workspaceLinks = { ...workspaceLinks, enabled, links: enabled ? workspaceLinks.links : [] };
      return Promise.resolve(publicLinksAnswer());
    },
    revokeWorkspacePublicDocLink: (...args) => {
      record("revokeWorkspacePublicDocLink", args);
      if (publicLinksFailure !== null) return Promise.resolve(publicLinksAnswer());
      const docId = args[2];
      if (!workspaceLinks.links.some((link) => link.docId === docId)) {
        return Promise.resolve({
          status: "error",
          message: "This doc's public link is already off.",
        });
      }
      workspaceLinks = {
        ...workspaceLinks,
        links: workspaceLinks.links.filter((link) => link.docId !== docId),
      };
      return Promise.resolve(publicLinksAnswer());
    },
    uploadDocImage: (request) => {
      record("uploadDocImage", [request]);
      uploads += 1;
      return Promise.resolve({
        status: "done",
        value: {
          _tag: "DocImageUploaded",
          image: {
            _tag: "DocImage",
            id: uploadImageId(uploads),
            docId: request.docId,
            contentType: "image/png",
            size: request.bytes.length,
            width: 64,
            height: 48,
          },
          formatVersion: 2,
        },
      });
    },
    pickDocImages: (request) => {
      record("pickDocImages", [request]);
      return Promise.resolve({
        status: "done",
        value: { images: options.pickedImages ?? [], notice: null },
      });
    },
    saveDocImage: (request) => {
      record("saveDocImage", [request]);
      return Promise.resolve({ status: "done", value: "saved" });
    },
    listDocLinkPreviews: (request) => {
      record("listDocLinkPreviews", [request]);
      return Promise.resolve({ status: "done", value: linkPreviews[request.docId] ?? [] });
    },
    resolveDocLinkPreview: (request) => {
      record("resolveDocLinkPreview", [request]);
      if (isViewer(request.docId)) return Promise.resolve(viewerRefusal);
      const preview = options.resolvable?.[request.url];
      return Promise.resolve({
        status: "done",
        value:
          preview === undefined
            ? null
            : { _tag: "DocLinkPreviewResolved", preview, formatVersion: 2 },
      });
    },
    onDocAgentRunsChanged: (listener) => {
      agentRunListeners.add(listener);
      return () => {
        agentRunListeners.delete(listener);
      };
    },
    onDocCommentsChanged: (listener) => {
      commentListeners.add(listener);
      return () => {
        commentListeners.delete(listener);
      };
    },
    onDocsChanged: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onDocSessionEvent: (listener) => {
      sessionListeners.add(listener);
      return () => {
        sessionListeners.delete(listener);
      };
    },
  };
  const pushDocSessionEvent = (event: DocSessionEvent) => {
    for (const listener of sessionListeners) {
      listener(event);
    }
  };
  /** Replaces the server's comments (as someone else's change would), without telling the window. */
  const setComments = (next: ReadonlyArray<DocCommentEncoded>) => {
    comments = next;
  };
  const pushDocAgentRunsChanged = (event: DocCommentsChangedEvent) => {
    for (const listener of agentRunListeners) listener(event);
  };

  const pushDocCommentsChanged = (event: DocCommentsChangedEvent) => {
    for (const listener of commentListeners) {
      listener(event);
    }
  };
  /** Makes `call` refuse with `message` from now on, or answer again (`null`). */
  const failVersions = (call: VersionCall, message: string | null) => {
    if (message === null) failingVersionCalls.delete(call);
    else failingVersionCalls.set(call, message);
  };
  /** Makes every Settings › Docs call refuse with `message` from now on, or answer again (`null`). */
  const failPublicLinks = (message: string | null) => {
    publicLinksFailure = message;
  };
  /** Replaces the workspace's public links on the server, without telling the window. */
  const setPublicLinks = (next: WorkspacePublicDocLinksEncoded) => {
    workspaceLinks = next;
  };
  /** Replaces a doc's listed link previews on the server, without telling the window. */
  const setLinkPreviews = (docId: string, next: ReadonlyArray<DocLinkPreviewEncoded>) => {
    linkPreviews = { ...linkPreviews, [docId]: next };
  };
  /** Holds each version read from now on until the test releases it (`heldVersionReads`). */
  const holdVersionReads = () => {
    holdingVersionReads = true;
  };
  return {
    api,
    docCalls,
    failVersions,
    failPublicLinks,
    setPublicLinks,
    holdVersionReads,
    heldVersionReads,
    setComments,
    setLinkPreviews,
    pushDocAgentRunsChanged,
    pushDocCommentsChanged,
    docUpdates,
    docCursors,
    closedSessions,
    pushDocs,
    pushDocSessionEvent,
  };
}
