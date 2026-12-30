import { DocRole } from "@zeke/shared";
import { docImageFormatVersionOf, type DocKind, isDocKind } from "@zeke/shared/docRules";
import {
  decodeDocSyncFrame,
  type DocSyncFrame,
  docMaxEncodedBytes,
  docPing,
  docPong,
  docSyncCloseCodes,
  docSyncProtocolVersion,
  encodeDocSyncFrame,
} from "@zeke/shared/docSyncProtocol";
import { Option, Schema } from "effect";
import * as Y from "yjs";
import { DocSocket } from "../src/main/docs/DocSocket.ts";
import type { OpenRawSocket, RawSocketHandlers } from "../src/main/sockets/scopedSocket.ts";
import {
  type FakeServer,
  isActiveMember,
  json,
  notFound,
  requestUrl,
  type TestUser,
} from "./accountsFakes.ts";

/**
 * Stand-ins for the doc side of the server: the doc and folder routes on
 * the fake server (`accountsFakes.ts`), with the real ones' checks in the
 * real order (sign-in, membership, the doc, the body; `docRoutes.ts`), and
 * a fake doc room behind `DocSocket.layerWith` that plays the room's part
 * (`docRoomCore.ts`) on each socket the app opens, over a real Yjs doc.
 * The workspace's public links routes (Settings › Docs) answer its owners
 * and admins, and follow the workspace's `publicDocLinksEnabled`.
 */

/** A doc on the fake server. */
export interface FakeDoc {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerId: string;
  title: string;
  folderId: string | null;
  /** Everyone but the owner who has it, with their role. */
  readonly access: Map<string, DocRole>;
  formatVersion: number;
  deleted: boolean;
  /** The public link's address while it is on. */
  publicLinkUrl: string | null;
  /** Who turned the public link on, while it is on. */
  publicLinkBy?: TestUser;
  /** The Space it was moved into (`spacesFakes.ts`); none by default. */
  spaceId?: string | null;
  /** Its kind; a prose doc when left out. */
  kind?: DocKind;
  /** Its folder in its Space, and its order key; sent only while the routes are `ordered`. */
  spaceFolderId?: string | null;
  position?: string | null;
}

export interface FakeFolder {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerId: string;
  name: string;
  position?: string | null;
}

const at = "2026-12-01T12:00:00.000Z";

/** The text a doc's tests write in, in the room and in every copy. */
export const docText = (ydoc: Y.Doc) => ydoc.getText("t").toJSON();

/** What a doc or folder route's body may hold, read loosely: each route takes its own fields. */
const RouteBody = Schema.fromJsonString(
  Schema.Struct({
    title: Schema.optionalKey(Schema.String),
    name: Schema.optionalKey(Schema.String),
    folderId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    target: Schema.optionalKey(Schema.Struct({ userId: Schema.optionalKey(Schema.String) })),
    role: Schema.optionalKey(DocRole),
    enabled: Schema.optionalKey(Schema.Boolean),
    kind: Schema.optionalKey(Schema.String),
    seed: Schema.optionalKey(Schema.Struct({ snapshot: Schema.String })),
    after: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ kind: Schema.String, id: Schema.String })),
    ),
    spaceId: Schema.optionalKey(Schema.String),
    place: Schema.optionalKey(
      Schema.Struct({
        spaceId: Schema.NullOr(Schema.String),
        folderId: Schema.NullOr(Schema.String),
      }),
    ),
  }),
);

/** What a comment route's body may hold, read loosely. */
const CommentBody = Schema.fromJsonString(
  Schema.Struct({
    body: Schema.optionalKey(Schema.String),
    quote: Schema.optionalKey(Schema.String),
    // A prose doc's range or a deck's place: kept as sent.
    anchor: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
    targetBlockId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    mentionedUserIds: Schema.optionalKey(Schema.Array(Schema.String)),
    resolved: Schema.optionalKey(Schema.Boolean),
  }),
);

/** A resolve request's body, read loosely. */
const ResolveBody = Schema.fromJsonString(
  Schema.Struct({ url: Schema.optionalKey(Schema.String) }),
);

/** A doc's link preview on the fake server, as the routes answer it. */
export interface FakeDocLinkPreview {
  readonly pageId: string;
  readonly url: string;
  readonly state: "loading" | "ready" | "none";
  readonly title?: string;
  readonly hasImage: boolean;
  readonly hasIcon: boolean;
}

/** A picture the fake server answers: its bytes and the type it says. */
export interface FakePicture {
  readonly bytes: Uint8Array;
  readonly type: string;
}

const placeChanged = () =>
  json(409, { _tag: "DocPlaceChanged", message: "This changed in the meantime. Try again." });

const pictureResponse = (picture: FakePicture) =>
  new Response(picture.bytes.slice(), {
    status: 200,
    headers: { "content-type": picture.type, "content-length": String(picture.bytes.length) },
  });

/** A comment on the fake server, as the routes answer it. */
export interface FakeComment {
  readonly _tag: "DocComment";
  readonly id: string;
  readonly docId: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly authorImage: null;
  readonly quote: string;
  readonly body: string;
  readonly mentionedUserIds: ReadonlyArray<string>;
  readonly targetBlockId: string | null;
  resolvedAt: string | null;
  resolvedByUserId: string | null;
  resolvedByName: string | null;
  readonly createdAt: string;
  readonly replies: Array<Record<string, unknown>>;
}

/** A kept version of a doc on the fake server, as the routes answer it (with its state). */
export interface FakeVersion {
  readonly id: string;
  readonly docId: string;
  readonly versionNumber: number;
  readonly title: string;
  readonly formatVersion: number;
  readonly createdAt: string;
  /** The whole Yjs state, base64. */
  readonly snapshot: string;
}

/** The update that changes nothing, as a viewer answers the room's `SyncStep1`. */
const isEmptyUpdate = (update: Uint8Array) =>
  update.length === 2 && update[0] === 0 && update[1] === 0;

/** A UUID for a doc or a folder, from a small number. */
export const docUuid = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Adds the doc and folder routes, the live check included, in front of whatever answers now. */
export const installDocRoutes = (server: FakeServer) => {
  const routes = {
    docs: [] as Array<FakeDoc>,
    folders: [] as Array<FakeFolder>,
    /** Whether the server keeps the order (`position`), as one from before it does not. */
    ordered: false,
    /** A Space folder that is not there any more. */
    goneFolderId: null as string | null,
    /** The key after the item an arranging call names; `undefined` when it is not there. */
    positionAfter(after: { readonly id: string } | null): string | undefined {
      if (after === null) return "Zz";
      const item =
        routes.docs.find((doc) => doc.id === after.id && !doc.deleted) ??
        routes.folders.find((folder) => folder.id === after.id);
      return item === undefined ? undefined : `${item.position ?? "a0"}V`;
    },
    comments: [] as Array<FakeComment>,
    /** The anchor each comment was made with, as the room would get it. */
    commentAnchors: new Map<string, unknown>(),
    /** Kept versions, newest first, each naming its doc. */
    versions: [] as Array<FakeVersion>,
    /** The version each copy was made from, by the new doc's id. */
    copiedFrom: new Map<string, string>(),
    /** Each doc's images, by image id. */
    images: new Map<string, { readonly docId: string } & FakePicture>(),
    /** What each doc made from a seed started with, by its id. */
    seeds: new Map<string, Uint8Array>(),
    /** The bytes of every image uploaded, in order. */
    uploads: [] as Array<Uint8Array>,
    /** Whether the workspace's storage is full: uploads answer `StoragePoolFull`. */
    storageFull: false,
    /** How many of the next uploads are refused as not an image (`InvalidWorkspaceRequest`). */
    imagesRefused: 0,
    /** Each doc's listed link previews, by doc id. */
    previews: new Map<string, Array<FakeDocLinkPreview>>(),
    /** Whether the workspace shows link previews. */
    previewsOn: true,
    /** Told as an Undo of an agent's change reaches the server, which then answers there is none. */
    onAgentUndo: undefined as ((docId: string) => void) | undefined,
    /** The page resolving each link lists. */
    resolvable: new Map<string, FakeDocLinkPreview>(),
    /** Each listed page's pictures, by `<pageId>/<image|icon>`. */
    previewPictures: new Map<string, FakePicture>(),
    next: 100,
    /** Adds a doc of `owner`'s in `workspaceId`; returns it. */
    addDoc(workspaceId: string, owner: TestUser, title: string): FakeDoc {
      routes.next += 1;
      const doc: FakeDoc = {
        id: docUuid(routes.next),
        workspaceId,
        ownerId: owner.id,
        title,
        folderId: null,
        access: new Map(),
        formatVersion: 1,
        deleted: false,
        publicLinkUrl: null,
      };
      routes.docs.push(doc);
      return doc;
    },
    /**
     * `PUT docs/<id>/space` past the doc check: the Space routes
     * (`spacesFakes.ts`) answer it; with none installed, `undefined`.
     */
    moveToSpace: (
      _doc: FakeDoc,
      _user: TestUser,
      _body: string | undefined,
    ): Response | undefined => undefined,
    /** The person's role on `doc`, or `undefined` when they do not have it. */
    roleOf(doc: FakeDoc, userId: string): DocRole | undefined {
      if (doc.deleted) return undefined;
      return doc.ownerId === userId ? "edit" : doc.access.get(userId);
    },
  };

  const docOf = (doc: FakeDoc, userId: string) => ({
    _tag: "Doc",
    id: doc.id,
    kind: doc.kind ?? "doc",
    spaceId: doc.spaceId ?? null,
    title: doc.title,
    ownerId: doc.ownerId,
    ownerName: "Owner",
    isOwner: doc.ownerId === userId,
    isShared: doc.access.size > 0 || (doc.spaceId ?? null) !== null,
    hasPublicLink: doc.publicLinkUrl !== null,
    role: routes.roleOf(doc, userId),
    folderId: doc.ownerId === userId ? doc.folderId : null,
    ...(routes.ordered
      ? { spaceFolderId: doc.spaceFolderId ?? null, position: doc.position ?? null }
      : {}),
    sharedChannelIds: [],
    sharedChannels: [],
    sharedPeople: [],
    formatVersion: doc.formatVersion,
    createdAt: at,
    updatedAt: at,
    editedAt: at,
  });

  const detailsOf = (doc: FakeDoc, userId: string) => ({
    ...docOf(doc, userId),
    _tag: "DocDetails",
    ownerImage: null,
    entries: [...doc.access].map(([entryUserId, role]) => ({
      kind: "user",
      userId: entryUserId,
      name: "Someone",
      image: null,
      role,
    })),
    publicLink:
      doc.publicLinkUrl === null || routes.roleOf(doc, userId) !== "edit"
        ? null
        : {
            url: doc.publicLinkUrl,
            enabledByUserId: userId,
            enabledByName: "Someone",
            enabledAt: at,
          },
  });

  const folderOf = (folder: FakeFolder) => ({
    _tag: "DocFolder",
    id: folder.id,
    name: folder.name,
    ...(routes.ordered ? { position: folder.position ?? null } : {}),
    createdAt: at,
    updatedAt: at,
  });

  const publicLinksOf = (workspaceId: string, enabled: boolean) => ({
    _tag: "WorkspacePublicDocLinks",
    enabled,
    links: routes.docs
      .filter(
        (doc) => doc.workspaceId === workspaceId && !doc.deleted && doc.publicLinkUrl !== null,
      )
      .map((doc) => ({
        docId: doc.id,
        title: doc.title,
        enabledByUserId: doc.publicLinkBy?.id ?? doc.ownerId,
        enabledByName: doc.publicLinkBy?.name ?? "Owner",
        enabledAt: at,
      })),
  });

  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const settings = /^\/api\/workspaces\/([^/]+)\/public-doc-links(?:\/([^/]+))?$/.exec(
      url.pathname,
    );
    if (settings !== null) {
      const [, workspaceId, docId] = settings;
      const method = init?.method ?? "GET";
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body = typeof init?.body === "string" ? init.body : undefined;
      server.requests.push({ method, path: url.pathname, headers, body });
      if (server.mode === "down") throw new TypeError("fetch failed");
      const bearer = headers["authorization"]?.replace(/^Bearer /, "");
      const user = bearer === undefined ? undefined : server.sessions.get(bearer);
      if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
      const workspace = server.workspaces.find(
        (candidate) => candidate.id === workspaceId && isActiveMember(candidate, user.id),
      );
      if (workspace === undefined) return notFound("WorkspaceNotFound");
      const role = workspace.roles.get(user.id);
      if (role !== "owner" && role !== "admin") {
        return json(403, {
          _tag: "WorkspaceActionNotAllowed",
          message: "Only owners and admins can do that.",
        });
      }
      const enabled = () => workspace.publicDocLinksEnabled !== false;
      if (docId === undefined && method === "GET") {
        return json(200, publicLinksOf(workspace.id, enabled()));
      }
      if (docId === undefined && method === "PATCH") {
        const parsed = Option.getOrElse(
          body === undefined ? Option.none() : Schema.decodeUnknownOption(RouteBody)(body),
          (): typeof RouteBody.Type => ({}),
        );
        if (parsed.enabled === undefined) {
          return json(400, { _tag: "InvalidWorkspaceRequest", message: "Send enabled." });
        }
        workspace.publicDocLinksEnabled = parsed.enabled;
        if (!parsed.enabled) {
          for (const doc of routes.docs) {
            if (doc.workspaceId === workspace.id) doc.publicLinkUrl = null;
          }
        }
        return json(200, publicLinksOf(workspace.id, enabled()));
      }
      if (docId !== undefined && method === "DELETE") {
        if (headers["content-type"] !== "application/json") {
          return json(400, { _tag: "InvalidWorkspaceRequest", message: "Send JSON." });
        }
        const doc = routes.docs.find(
          (candidate) =>
            candidate.id === docId &&
            candidate.workspaceId === workspace.id &&
            !candidate.deleted &&
            candidate.publicLinkUrl !== null,
        );
        if (doc === undefined) {
          return json(404, { _tag: "PublicDocLinkNotFound", message: "No link." });
        }
        doc.publicLinkUrl = null;
        return json(200, publicLinksOf(workspace.id, enabled()));
      }
      return new Response("Not found", { status: 404 });
    }
    const match = /^\/api\/workspaces\/([^/]+)\/(docs|doc-folders)(?:\/([^/]+))?(?:\/(.+))?$/.exec(
      url.pathname,
    );
    if (match === null) {
      return answering(input, init);
    }
    const [, workspaceId, collection, item, action] = match;
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    const bytes = init?.body instanceof Uint8Array ? init.body : undefined;
    server.requests.push({ method, path: url.pathname, headers, body });
    if (server.mode === "down") throw new TypeError("fetch failed");
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === workspaceId && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    const parsed = Option.getOrElse(
      body === undefined ? Option.none() : Schema.decodeUnknownOption(RouteBody)(body),
      (): typeof RouteBody.Type => ({}),
    );

    if (collection === "doc-folders" && action === "position" && method === "PUT") {
      const folder = routes.folders.find((each) => each.id === item && each.ownerId === user.id);
      if (folder === undefined) return notFound("DocFolderNotFound");
      const position = routes.positionAfter(parsed.after ?? null);
      if (position === undefined) return placeChanged();
      folder.position = position;
      return json(200, folderOf(folder));
    }
    if (collection === "doc-folders") {
      if (item === undefined && method === "POST") {
        routes.next += 1;
        const folder: FakeFolder = {
          id: docUuid(routes.next),
          workspaceId: workspace.id,
          ownerId: user.id,
          name: parsed.name ?? "",
        };
        routes.folders.push(folder);
        return json(200, folderOf(folder));
      }
      const folder = routes.folders.find(
        (candidate) => candidate.id === item && candidate.ownerId === user.id,
      );
      if (folder === undefined) return notFound("DocFolderNotFound");
      if (method === "PATCH") {
        folder.name = parsed.name ?? "";
        return json(200, folderOf(folder));
      }
      if (method === "DELETE") {
        routes.folders = routes.folders.filter((candidate) => candidate !== folder);
        const moved = routes.docs.filter((doc) => doc.folderId === folder.id);
        for (const doc of moved) doc.folderId = null;
        return json(200, {
          _tag: "DocFolderDeleted",
          id: folder.id,
          movedDocIds: moved.map((doc) => doc.id),
        });
      }
      return new Response("Not found", { status: 404 });
    }

    if (item === undefined) {
      if (method === "GET") {
        return json(200, {
          _tag: "DocList",
          docs: routes.docs
            .filter((doc) => doc.workspaceId === workspace.id && routes.roleOf(doc, user.id))
            .map((doc) => docOf(doc, user.id)),
          folders: routes.folders
            .filter((folder) => folder.workspaceId === workspace.id && folder.ownerId === user.id)
            .map(folderOf),
        });
      }
      if (method === "POST") {
        const doc = routes.addDoc(workspace.id, user, parsed.title ?? "");
        if (typeof parsed.folderId === "string") doc.folderId = parsed.folderId;
        if (parsed.kind !== undefined && isDocKind(parsed.kind)) doc.kind = parsed.kind;
        if (parsed.seed !== undefined) {
          routes.seeds.set(doc.id, Buffer.from(parsed.seed.snapshot, "base64"));
        }
        return json(200, docOf(doc, user.id));
      }
      return new Response("Not found", { status: 404 });
    }
    const doc = routes.docs.find(
      (candidate) =>
        candidate.id === item &&
        candidate.workspaceId === workspace.id &&
        routes.roleOf(candidate, user.id) !== undefined,
    );
    if (doc === undefined) return notFound("DocNotFound");
    const role = routes.roleOf(doc, user.id);
    const isOwner = doc.ownerId === user.id;
    if (action === "live/check" && method === "POST") {
      return json(200, { _tag: "DocLiveChecked", role, formatVersion: doc.formatVersion });
    }
    if (action !== undefined && /^agent-runs\/[^/]+\/undo$/.test(action) && method === "POST") {
      routes.onAgentUndo?.(doc.id);
      return notFound("DocNotFound");
    }
    if (action !== undefined && /^comments(?:\/|$)/.test(action)) {
      // Comments are for `comment` and `edit`: a viewer is refused every route.
      if (role === "view") return json(403, { _tag: "DocActionNotAllowed", message: "No." });
      const request = Option.getOrElse(
        body === undefined ? Option.none() : Schema.decodeUnknownOption(CommentBody)(body),
        (): typeof CommentBody.Type => ({}),
      );
      if (action === "comments" && method === "GET") {
        return json(200, {
          _tag: "DocCommentList",
          comments: routes.comments.filter((each) => each.docId === doc.id),
        });
      }
      if (action === "comments" && method === "POST") {
        routes.next += 1;
        const comment: FakeComment = {
          _tag: "DocComment",
          id: docUuid(routes.next),
          docId: doc.id,
          authorId: user.id,
          authorName: user.name,
          authorImage: null,
          quote: request.quote ?? "",
          body: request.body ?? "",
          mentionedUserIds: request.mentionedUserIds ?? [],
          targetBlockId: request.targetBlockId ?? null,
          resolvedAt: null,
          resolvedByUserId: null,
          resolvedByName: null,
          createdAt: at,
          replies: [],
        };
        routes.comments.push(comment);
        routes.commentAnchors.set(comment.id, request.anchor ?? null);
        return json(200, comment);
      }
      const [, commentId, step] = action.split("/");
      const comment = routes.comments.find(
        (each) => each.id === commentId && each.docId === doc.id,
      );
      if (comment === undefined) return notFound("DocCommentNotFound");
      if (step === "replies" && method === "POST") {
        routes.next += 1;
        const reply = {
          _tag: "DocCommentReply",
          id: docUuid(routes.next),
          commentId: comment.id,
          authorId: user.id,
          authorName: user.name,
          authorImage: null,
          body: request.body ?? "",
          mentionedUserIds: request.mentionedUserIds ?? [],
          createdAt: at,
        };
        comment.replies.push(reply);
        return json(200, reply);
      }
      if (step === "resolve" && method === "POST") {
        const resolved = request.resolved === true;
        comment.resolvedAt = resolved ? at : null;
        comment.resolvedByUserId = resolved ? user.id : null;
        comment.resolvedByName = resolved ? user.name : null;
        return json(200, comment);
      }
      return new Response("Not found", { status: 404 });
    }
    if (action === "images" && method === "POST") {
      if (headers["content-type"] !== "application/octet-stream") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Send bytes." });
      }
      if (role !== "edit") return json(403, { _tag: "DocActionNotAllowed", message: "No." });
      if (routes.storageFull) {
        return json(409, { _tag: "StoragePoolFull", message: "Full." });
      }
      if (bytes === undefined || bytes.length === 0) {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Send bytes." });
      }
      if (routes.imagesRefused > 0) {
        routes.imagesRefused -= 1;
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Not an image." });
      }
      routes.uploads.push(bytes);
      routes.next += 1;
      const id = docUuid(routes.next);
      routes.images.set(id, { docId: doc.id, bytes, type: "image/png" });
      // As the server's: a deck's or a workbook's layout keeps its format.
      doc.formatVersion = Math.max(doc.formatVersion, docImageFormatVersionOf(doc.kind ?? "doc"));
      return json(200, {
        _tag: "DocImageUploaded",
        image: {
          _tag: "DocImage",
          id,
          docId: doc.id,
          contentType: "image/png",
          size: bytes.length,
          width: 64,
          height: 48,
        },
        formatVersion: doc.formatVersion,
      });
    }
    if (action !== undefined && /^images\/[^/]+$/.test(action) && method === "GET") {
      const image = routes.images.get(action.slice("images/".length));
      if (image === undefined || image.docId !== doc.id) return notFound("DocImageNotFound");
      return pictureResponse(image);
    }
    if (action === "link-previews" && method === "GET") {
      return json(200, {
        _tag: "DocLinkPreviewList",
        previews: routes.previewsOn ? (routes.previews.get(doc.id) ?? []) : [],
      });
    }
    if (action === "link-previews/resolve" && method === "POST") {
      if (role !== "edit") return json(403, { _tag: "DocActionNotAllowed", message: "No." });
      const asked = Option.getOrUndefined(
        body === undefined ? Option.none() : Schema.decodeUnknownOption(ResolveBody)(body),
      )?.url;
      const page = asked === undefined ? undefined : routes.resolvable.get(asked);
      if (!routes.previewsOn || page === undefined) return notFound("DocLinkPreviewNotFound");
      const listed = routes.previews.get(doc.id) ?? [];
      routes.previews.set(doc.id, [...listed.filter((each) => each.url !== page.url), page]);
      return json(200, { _tag: "DocLinkPreviewResolved", preview: page, formatVersion: 2 });
    }
    const pictureMatch = /^link-previews\/([^/]+)\/(image|icon)$/.exec(action ?? "");
    if (pictureMatch !== null && method === "GET") {
      const [, pageId, picture] = pictureMatch;
      const listed =
        routes.previewsOn &&
        (routes.previews.get(doc.id) ?? []).some((each) => each.pageId === pageId);
      const found = routes.previewPictures.get(`${pageId}/${picture}`);
      if (!listed || found === undefined) return notFound("DocLinkPreviewNotFound");
      return pictureResponse(found);
    }
    if (action !== undefined && /^versions(?:\/|$)/.test(action)) {
      // Only an editor may read the versions and copy one.
      if (role !== "edit") return json(403, { _tag: "DocActionNotAllowed", message: "No." });
      const summaryOf = ({ snapshot: _snapshot, ...version }: FakeVersion) => ({
        _tag: "DocVersionSummary",
        ...version,
      });
      if (action === "versions" && method === "GET") {
        return json(200, {
          _tag: "DocVersionList",
          versions: routes.versions.filter((each) => each.docId === doc.id).map(summaryOf),
        });
      }
      const [, versionId, step] = action.split("/");
      const version = routes.versions.find(
        (each) => each.id === versionId && each.docId === doc.id,
      );
      if (version === undefined) return notFound("DocVersionNotFound");
      if (step === undefined && method === "GET") {
        return json(200, { ...version, _tag: "DocVersionDetail" });
      }
      if (step === "copy" && method === "POST") {
        const copy = routes.addDoc(workspace.id, user, `${version.title} (copy)`);
        routes.copiedFrom.set(copy.id, version.id);
        return json(200, docOf(copy, user.id));
      }
      return new Response("Not found", { status: 404 });
    }
    if (action === undefined && method === "GET") return json(200, detailsOf(doc, user.id));
    if (action === undefined && method === "PATCH") {
      if (role !== "edit") return json(403, { _tag: "DocActionNotAllowed", message: "No." });
      doc.title = parsed.title ?? "";
      return json(200, docOf(doc, user.id));
    }
    if (action === undefined && method === "DELETE") {
      if (!isOwner) return json(403, { _tag: "DocActionNotAllowed", message: "No." });
      doc.deleted = true;
      return json(200, { _tag: "DocDeleted", id: doc.id });
    }
    if (action === "folder" && method === "PUT") {
      if (!isOwner) return json(403, { _tag: "DocActionNotAllowed", message: "No." });
      doc.folderId = parsed.folderId ?? null;
      return json(200, docOf(doc, user.id));
    }
    if (action === "space-folder" && method === "PUT") {
      if (doc.spaceId === undefined || doc.spaceId === null || role !== "edit") {
        return json(403, { _tag: "SpaceActionNotAllowed", message: "No." });
      }
      if (parsed.spaceId !== undefined && parsed.spaceId !== doc.spaceId) return placeChanged();
      if (parsed.folderId != null && parsed.folderId === routes.goneFolderId)
        return notFound("SpaceFolderNotFound");
      doc.spaceFolderId = parsed.folderId ?? null;
      doc.position = null;
      return json(200, docOf(doc, user.id));
    }
    if (action === "position" && method === "PUT") {
      const spaceId = doc.spaceId ?? null;
      const folderId = spaceId === null ? doc.folderId : (doc.spaceFolderId ?? null);
      const { place } = parsed;
      if (place !== undefined && (place.spaceId !== spaceId || place.folderId !== folderId)) {
        return placeChanged();
      }
      const position = routes.positionAfter(parsed.after ?? null);
      if (position === undefined) return placeChanged();
      doc.position = position;
      return json(200, docOf(doc, user.id));
    }
    if (action === "public-link" && method === "POST") {
      if (role !== "edit") return json(403, { _tag: "DocActionNotAllowed", message: "No." });
      if (parsed.enabled === true && workspace.publicDocLinksEnabled === false) {
        return json(403, {
          _tag: "PublicDocLinksDisabled",
          message: "Public links are turned off for this workspace.",
        });
      }
      routes.next += 1;
      doc.publicLinkUrl = parsed.enabled === true ? `https://zeke.test/p/link${routes.next}` : null;
      doc.publicLinkBy = user;
      return json(200, detailsOf(doc, user.id));
    }
    if (action === "make-private" && method === "POST") {
      if (!isOwner) return json(403, { _tag: "DocActionNotAllowed", message: "No." });
      doc.access.clear();
      doc.spaceId = null;
      doc.publicLinkUrl = null;
      return json(200, detailsOf(doc, user.id));
    }
    if (action === "space" && method === "PUT") {
      // The Space routes (`spacesFakes.ts`) check the Space and move it.
      const moved = routes.moveToSpace(doc, user, body);
      return moved === undefined ? notFound("SpaceNotFound") : moved;
    }
    if ((action === "share" || action === "unshare") && method === "POST") {
      if (!isOwner) return json(403, { _tag: "DocActionNotAllowed", message: "No." });
      const userId = parsed.target?.userId;
      if (userId !== undefined) {
        if (action === "unshare") doc.access.delete(userId);
        else if (parsed.role !== undefined) doc.access.set(userId, parsed.role);
      }
      return json(200, detailsOf(doc, user.id));
    }
    return new Response("Not found", { status: 404 });
  };
  return Object.assign(routes, { detailsOf });
};

export type DocRoutes = ReturnType<typeof installDocRoutes>;

/** One socket the app opened to a doc, as the fake room sees it. */
export interface FakeDocSocket {
  /** The address it opened, query included; empty for a room peer. */
  readonly url: string;
  readonly docId: string;
  readonly userId: string | undefined;
  readonly headers: Record<string, string>;
  readonly accepted: boolean;
  /** The frames the app sent, decoded, in order (`ping` as text). */
  readonly received: Array<DocSyncFrame | string>;
  closedByApp: boolean;
  closedByRoom: boolean;
  readonly send: (frame: DocSyncFrame) => void;
  readonly close: (code: number) => void;
}

/**
 * The fake room of every doc on `routes`. A socket opens when its token is
 * a session whose person has the doc (an active member with a role), as
 * the Worker checks before the upgrade; otherwise it fails without
 * opening. On open the room sends `Hello` and its `SyncStep1`. It stores
 * an editor's non-empty update, relays it to the doc's other sockets and
 * acknowledges it; refuses anyone else's with `read_only`. `ping` gets
 * `pong` unless `silent`. With `hang`, no socket opens or fails.
 */
export const makeFakeDocRoom = (server: FakeServer, routes: DocRoutes) => {
  const ydocs = new Map<string, Y.Doc>();
  const room = {
    sockets: [] as Array<FakeDocSocket>,
    silent: false,
    hang: false,
    /** Closes every new socket at once, as an unreachable room does. */
    refuses: false,
    /** Refuses every update with `invalid_frame` while set. */
    unreadable: false,
    /** Stores updates without acknowledging them while set. */
    noAcks: false,
    /** The size limit `Hello` says, and past which an update is refused with `doc_too_large`. */
    maxDocBytes: docMaxEncodedBytes,
  };

  const ydocOf = (docId: string) => {
    const known = ydocs.get(docId);
    if (known !== undefined) return known;
    const created = new Y.Doc();
    const seed = routes.seeds.get(docId);
    if (seed !== undefined) Y.applyUpdate(created, seed);
    ydocs.set(docId, created);
    return created;
  };

  const isOpen = (socket: FakeDocSocket) =>
    socket.accepted && !socket.closedByApp && !socket.closedByRoom;

  const roleNow = (socket: FakeDocSocket) => {
    const doc = routes.docs.find((candidate) => candidate.id === socket.docId);
    return doc === undefined || socket.userId === undefined
      ? undefined
      : routes.roleOf(doc, socket.userId);
  };

  const helloFor = (socket: FakeDocSocket): DocSyncFrame => {
    const doc = routes.docs.find((candidate) => candidate.id === socket.docId);
    return {
      kind: "Hello",
      protocolVersion: docSyncProtocolVersion,
      role: roleNow(socket) ?? "view",
      formatVersion: doc?.formatVersion ?? 1,
      maxDocBytes: room.maxDocBytes,
    };
  };

  const receiveUpdate = (socket: FakeDocSocket, update: Uint8Array, clientSeq: number) => {
    if (room.unreadable) {
      socket.send({ kind: "Error", code: "invalid_frame", message: "No.", clientSeq });
      return;
    }
    if (roleNow(socket) !== "edit") {
      if (!isEmptyUpdate(update)) {
        socket.send(
          clientSeq > 0
            ? { kind: "Error", code: "read_only", message: "No.", clientSeq }
            : { kind: "Error", code: "read_only", message: "No." },
        );
      }
      return;
    }
    const stored = ydocOf(socket.docId);
    if (Y.mergeUpdates([Y.encodeStateAsUpdate(stored), update]).length > room.maxDocBytes) {
      socket.send(
        clientSeq > 0
          ? { kind: "Error", code: "doc_too_large", message: "No.", clientSeq }
          : { kind: "Error", code: "doc_too_large", message: "No." },
      );
      return;
    }
    Y.applyUpdate(stored, update);
    for (const other of room.sockets) {
      if (other !== socket && other.docId === socket.docId && isOpen(other)) {
        other.send({ kind: "Update", clientSeq: 0, update });
      }
    }
    if (clientSeq > 0 && !room.noAcks) socket.send({ kind: "Ack", clientSeq });
  };

  const open: OpenRawSocket = (url, headers, handlers: RawSocketHandlers) => {
    const match = /\/api\/workspaces\/([^/]+)\/docs\/([^/]+)\/live$/.exec(new URL(url).pathname);
    const docId = match?.[2] ?? "";
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    const workspace = server.workspaces.find((candidate) => candidate.id === match?.[1]);
    const doc = routes.docs.find((candidate) => candidate.id === docId);
    const accepted =
      !room.hang &&
      !room.refuses &&
      server.mode === "up" &&
      user !== undefined &&
      workspace !== undefined &&
      isActiveMember(workspace, user.id) &&
      doc !== undefined &&
      routes.roleOf(doc, user.id) !== undefined;
    const socket: FakeDocSocket = {
      url,
      docId,
      userId: user?.id,
      headers,
      accepted,
      received: [],
      closedByApp: false,
      closedByRoom: false,
      send: (frame) => {
        if (isOpen(socket)) handlers.receivedBinary(encodeDocSyncFrame(frame));
      },
      close: (code) => {
        if (!isOpen(socket)) return;
        socket.closedByRoom = true;
        handlers.closed(code);
      },
    };
    room.sockets.push(socket);
    if (!room.hang) {
      if (accepted) {
        handlers.opened();
        socket.send(helloFor(socket));
        socket.send({ kind: "SyncStep1", stateVector: Y.encodeStateVector(ydocOf(docId)) });
      } else {
        socket.closedByRoom = true;
        handlers.closed(1006);
      }
    }
    return {
      send: (data) => {
        if (!isOpen(socket)) return;
        if (typeof data === "string") {
          socket.received.push(data);
          if (data === docPing && !room.silent) handlers.receivedText(docPong);
          return;
        }
        const frame = decodeDocSyncFrame(data);
        if (frame === null) return;
        socket.received.push(frame);
        if (frame.kind === "SyncStep1") {
          socket.send({
            kind: "SyncStep2",
            update: Y.encodeStateAsUpdate(ydocOf(docId), frame.stateVector),
          });
        } else if (frame.kind === "SyncStep2") {
          receiveUpdate(socket, frame.update, 0);
        } else if (frame.kind === "Update") {
          receiveUpdate(socket, frame.update, frame.clientSeq);
        }
      },
      close: () => {
        socket.closedByApp = true;
      },
    };
  };

  return Object.assign(room, {
    layer: DocSocket.layerWith(open),
    /** The sockets still open, to `docId` if given. */
    openSockets: (docId?: string) =>
      room.sockets.filter(
        (socket) => isOpen(socket) && (docId === undefined || socket.docId === docId),
      ),
    /** The room's copy of the doc. */
    ydocOf,
    /** Someone else edits the doc in the room: stored, and relayed to every open socket. */
    edit: (docId: string, change: (ydoc: Y.Doc) => void) => {
      const ydoc = ydocOf(docId);
      const before = Y.encodeStateVector(ydoc);
      change(ydoc);
      const update = Y.encodeStateAsUpdate(ydoc, before);
      for (const socket of room.sockets) {
        if (socket.docId === docId && isOpen(socket)) {
          socket.send({ kind: "Update", clientSeq: 0, update });
        }
      }
    },
    /**
     * A second person's client in the doc, as another computer would be:
     * its own copy, kept in step with the room while connected (the room's
     * relays applied, its own edits sent as they are made), and caught up
     * both ways when it connects again. `userId` needs `edit` on the doc.
     */
    peer: (docId: string, userId: string) => {
      const ydoc = new Y.Doc();
      let connected = true;
      const socket: FakeDocSocket = {
        url: "",
        docId,
        userId,
        headers: {},
        accepted: true,
        received: [],
        closedByApp: false,
        closedByRoom: false,
        send: (frame) => {
          if (connected && frame.kind === "Update") Y.applyUpdate(ydoc, frame.update, room);
        },
        close: () => undefined,
      };
      room.sockets.push(socket);
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(ydocOf(docId)), room);
      ydoc.on("update", (update: Uint8Array, origin: unknown) => {
        if (connected && origin !== room) receiveUpdate(socket, update, 0);
      });
      return {
        ydoc,
        disconnect: () => {
          connected = false;
        },
        connect: () => {
          connected = true;
          const shared = ydocOf(docId);
          receiveUpdate(socket, Y.encodeStateAsUpdate(ydoc, Y.encodeStateVector(shared)), 0);
          Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(shared, Y.encodeStateVector(ydoc)), room);
        },
      };
    },
    /** The person's role changed (or `null`: lost): a fresh `Hello`, or a close with `accessEnded`. */
    setRole: (docId: string, userId: string, role: DocRole | null) => {
      const doc = routes.docs.find((candidate) => candidate.id === docId);
      if (doc === undefined) return;
      if (role === null) doc.access.delete(userId);
      else doc.access.set(userId, role);
      for (const socket of room.sockets) {
        if (socket.docId !== docId || socket.userId !== userId || !isOpen(socket)) continue;
        if (role === null) socket.close(docSyncCloseCodes.accessEnded);
        else socket.send(helloFor(socket));
      }
    },
    /** The doc is deleted: its sockets close with `docDeleted`. */
    deleteDoc: (docId: string) => {
      const doc = routes.docs.find((candidate) => candidate.id === docId);
      if (doc !== undefined) doc.deleted = true;
      for (const socket of room.sockets) {
        if (socket.docId === docId) socket.close(docSyncCloseCodes.docDeleted);
      }
    },
    /** Closes every open socket of the doc with `code`. */
    closeAll: (docId: string, code: number) => {
      for (const socket of room.sockets) {
        if (socket.docId === docId) socket.close(code);
      }
    },
  });
};

export type FakeDocRoom = ReturnType<typeof makeFakeDocRoom>;

/** The `Update` frames the app sent on `socket`. */
export const updatesOn = (socket: FakeDocSocket | undefined) =>
  (socket?.received ?? []).flatMap((frame) =>
    typeof frame !== "string" && frame.kind === "Update" ? [frame] : [],
  );
