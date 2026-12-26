import { DocRole } from "@zeke/shared";
import { Schema } from "effect";
import type { installDocRoutes } from "./docsFakes.ts";
import {
  type FakeServer,
  isActiveMember,
  json,
  notFound,
  requestUrl,
  type TestUser,
} from "./accountsFakes.ts";

/**
 * Stand-ins for the Space routes on the fake server (`accountsFakes.ts`),
 * with the real ones' checks in the real order (sign-in, membership of the
 * workspace, membership of the Space, then the role; `spaceRoutes.ts`): a
 * Space the person is not in answers `SpaceNotFound`. Creating one takes
 * its first members in the same request; `refuseMembers` makes naming
 * any of those people refuse the whole request with
 * `SpaceMemberNotAddable`, as the server does for someone not in the
 * workspace. Managing a Space follows the real rules too: its editors
 * rename it and manage members, it always keeps one editor
 * (`SpaceLastEditor`), and its creator deletes it while a member, else any
 * editor. With the doc routes given, `PUT docs/<id>/space` moves its
 * owner's doc into a Space where they can edit.
 */

export interface FakeSpace {
  readonly id: string;
  readonly workspaceId: string;
  name: string;
  description: string | null;
  readonly createdBy: string;
  readonly members: Map<string, DocRole>;
  /** Its folders, sent (with `position`) only while the doc routes are `ordered`. */
  readonly folders: Array<{ readonly id: string; name: string; position: string | null }>;
  position: string | null;
  readonly docs: Array<{ readonly id: string; readonly ownerId: string; title: string }>;
}

const at = "2026-12-11T10:00:00.000Z";

const notAllowed = () =>
  json(403, { _tag: "SpaceActionNotAllowed", message: "Your role does not allow this." });

const decodeBody = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));
const isRole = Schema.is(DocRole);
const decodeFirstMembers = Schema.decodeUnknownSync(
  Schema.Struct({ userIds: Schema.Array(Schema.String), role: DocRole }),
);

const decodeAfter = Schema.decodeUnknownSync(
  Schema.Struct({ after: Schema.NullOr(Schema.Struct({ id: Schema.String })) }),
);
const placeChanged = () =>
  json(409, { _tag: "DocPlaceChanged", message: "This changed in the meantime. Try again." });

const spaceUuid = (n: number) => `70000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const lastEditor = () =>
  json(409, { _tag: "SpaceLastEditor", message: "A Space needs an editor." });

const editorsOf = (space: FakeSpace) =>
  [...space.members.values()].filter((role) => role === "edit").length;

/** Whether `userId` may delete the Space: its creator while a member, else any editor. */
const mayDelete = (space: FakeSpace, userId: string) =>
  space.createdBy === userId ||
  (!space.members.has(space.createdBy) && space.members.get(userId) === "edit");

export const installSpaceRoutes = (
  server: FakeServer,
  docRoutes?: ReturnType<typeof installDocRoutes>,
) => {
  const routes = {
    spaces: [] as Array<FakeSpace>,
    refuseMembers: new Set<string>(),
    next: 0,
    /** Adds a Space of `creator`'s in `workspaceId`, with `members` beside them; returns it. */
    addSpace(
      workspaceId: string,
      creator: TestUser,
      name: string,
      members: ReadonlyArray<readonly [TestUser, DocRole]> = [],
    ): FakeSpace {
      routes.next += 1;
      const space: FakeSpace = {
        id: spaceUuid(routes.next),
        workspaceId,
        name,
        description: null,
        createdBy: creator.id,
        members: new Map([
          [creator.id, "edit"],
          ...members.map(([user, role]) => [user.id, role] as const),
        ]),
        folders: [],
        position: null,
        docs: [],
      };
      routes.spaces.push(space);
      return space;
    },
  };

  const folderOf = (folder: FakeSpace["folders"][number]) => ({
    _tag: "SpaceFolder",
    ...folder,
    createdAt: at,
    updatedAt: at,
  });

  const summaryOf = (space: FakeSpace, userId: string) => ({
    _tag: "SpaceSummary",
    id: space.id,
    name: space.name,
    description: space.description,
    createdBy: space.createdBy,
    role: space.members.get(userId),
    canDelete: mayDelete(space, userId),
    memberCount: space.members.size,
    ...(docRoutes?.ordered === true
      ? { position: space.position, folders: space.folders.map(folderOf) }
      : {}),
    createdAt: at,
    updatedAt: at,
  });

  const detailsOf = (space: FakeSpace, userId: string) => ({
    ...summaryOf(space, userId),
    _tag: "SpaceDetails",
    members: [...space.members].map(([memberId, role]) => ({
      userId: memberId,
      name: memberId,
      image: null,
      role,
    })),
  });

  const docOf = (space: FakeSpace, doc: FakeSpace["docs"][number], userId: string) => ({
    _tag: "Doc",
    id: doc.id,
    kind: "doc",
    spaceId: space.id,
    title: doc.title,
    ownerId: doc.ownerId,
    ownerName: "Owner",
    isOwner: doc.ownerId === userId,
    isShared: true,
    hasPublicLink: false,
    role: space.members.get(userId),
    folderId: null,
    sharedChannelIds: [],
    sharedChannels: [],
    sharedPeople: [],
    formatVersion: 1,
    createdAt: at,
    updatedAt: at,
    editedAt: at,
  });

  if (docRoutes !== undefined) {
    docRoutes.moveToSpace = (doc, user, body) => {
      const moving = body === undefined ? {} : decodeBody(JSON.parse(body));
      const spaceId = moving["spaceId"];
      const folderId = moving["folderId"];
      const space = routes.spaces.find(
        (candidate) =>
          candidate.id === spaceId &&
          candidate.workspaceId === doc.workspaceId &&
          candidate.members.has(user.id),
      );
      if (doc.ownerId !== user.id) {
        return json(403, { _tag: "DocActionNotAllowed", message: "Not the owner." });
      }
      if (space === undefined) return notFound("SpaceNotFound");
      if (space.members.get(user.id) !== "edit") return notAllowed();
      doc.access.clear();
      doc.publicLinkUrl = null;
      doc.spaceId = space.id;
      doc.spaceFolderId = typeof folderId === "string" ? folderId : null;
      doc.position = null;
      return json(200, docRoutes.detailsOf(doc, user.id));
    };
  }

  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const matched =
      /^\/api\/workspaces\/([^/]+)\/spaces(?:\/([^/]+)(?:\/(docs|members|leave|position|folders)(?:\/([^/]+))?(\/position)?)?)?$/.exec(
        url.pathname,
      );
    if (matched === null) {
      return answering(input, init);
    }
    const [, workspaceId, spaceId, action, item, ofItem] = matched;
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
    const parsed: Record<string, unknown> = body === undefined ? {} : decodeBody(JSON.parse(body));
    if (spaceId === undefined) {
      if (method === "GET") {
        return json(200, {
          _tag: "SpaceList",
          spaces: routes.spaces
            .filter((space) => space.workspaceId === workspace.id && space.members.has(user.id))
            .toSorted((a, b) => a.name.localeCompare(b.name))
            .map((space) => summaryOf(space, user.id)),
        });
      }
      if (method === "POST") {
        const name = typeof parsed["name"] === "string" ? parsed["name"].trim() : "";
        if (name === "") {
          return json(400, { _tag: "InvalidWorkspaceRequest", message: "Send a name." });
        }
        const first = decodeFirstMembers(parsed["members"] ?? { userIds: [], role: "edit" });
        if (first.userIds.some((userId) => routes.refuseMembers.has(userId))) {
          return json(400, {
            _tag: "SpaceMemberNotAddable",
            message: "Refused.",
          });
        }
        const space = routes.addSpace(workspace.id, user, name);
        space.description =
          typeof parsed["description"] === "string" ? parsed["description"] : null;
        for (const userId of first.userIds) {
          if (userId !== user.id) space.members.set(userId, first.role);
        }
        return json(200, detailsOf(space, user.id));
      }
      return answering(input, init);
    }
    const space = routes.spaces.find(
      (candidate) =>
        candidate.id === spaceId &&
        candidate.workspaceId === workspace.id &&
        candidate.members.has(user.id),
    );
    if (space === undefined) return notFound("SpaceNotFound");
    const canEdit = space.members.get(user.id) === "edit";
    if (action === undefined && method === "GET") {
      return json(200, detailsOf(space, user.id));
    }
    if (action === "docs" && method === "GET") {
      return json(200, {
        _tag: "SpaceDocList",
        docs: space.docs.map((doc) => docOf(space, doc, user.id)),
      });
    }
    if (action === "docs" && method === "POST") {
      if (!canEdit) return notAllowed();
      routes.next += 1;
      const doc = {
        id: `71000000-0000-4000-8000-${String(routes.next).padStart(12, "0")}`,
        ownerId: user.id,
        title: typeof parsed["title"] === "string" ? parsed["title"] : "",
      };
      space.docs.unshift(doc);
      return json(200, docOf(space, doc, user.id));
    }
    if (action === "position" && method === "PUT") {
      const after = routes.spaces.find((each) => each.id === parsed["after"]);
      if (parsed["after"] !== null && after === undefined) return placeChanged();
      space.position = after === undefined ? "Zz" : `${after.position ?? "a0"}V`;
      return json(200, {
        _tag: "SpaceList",
        spaces: routes.spaces
          .filter((each) => each.members.has(user.id))
          .map((each) => summaryOf(each, user.id)),
      });
    }
    if (action === "folders") {
      if (!canEdit) return notAllowed();
      if (item === undefined) {
        routes.next += 1;
        const id = `72000000-0000-4000-8000-${String(routes.next).padStart(12, "0")}`;
        const made = { id, name: String(parsed["name"]), position: null };
        space.folders.push(made);
        return json(200, folderOf(made));
      }
      const folder = space.folders.find((each) => each.id === item);
      if (folder === undefined) return notFound("SpaceFolderNotFound");
      if (method === "DELETE") {
        space.folders.splice(space.folders.indexOf(folder), 1);
        return json(200, { _tag: "SpaceFolderDeleted", id: folder.id });
      }
      if (ofItem === undefined) {
        folder.name = String(parsed["name"]);
      } else {
        const { after } = decodeAfter(parsed);
        const position = docRoutes?.positionAfter(after);
        if (position === undefined) return placeChanged();
        folder.position = position;
      }
      return json(200, folderOf(folder));
    }
    if (action === undefined && method === "PATCH") {
      if (!canEdit) return notAllowed();
      if (typeof parsed["name"] === "string") space.name = parsed["name"];
      if (parsed["description"] !== undefined) {
        space.description =
          typeof parsed["description"] === "string" ? parsed["description"] : null;
      }
      return json(200, detailsOf(space, user.id));
    }
    if (action === undefined && method === "DELETE") {
      if (!mayDelete(space, user.id)) return notAllowed();
      routes.spaces.splice(routes.spaces.indexOf(space), 1);
      return json(200, { _tag: "SpaceDeleted", id: space.id });
    }
    if (action === "leave" && method === "POST") {
      if (space.members.get(user.id) === "edit" && editorsOf(space) === 1) return lastEditor();
      space.members.delete(user.id);
      return json(200, { _tag: "SpaceLeft", id: space.id });
    }
    if (action === "members" && item !== undefined && method === "DELETE") {
      if (!canEdit) return notAllowed();
      if (item === user.id) return notAllowed();
      if (space.members.get(item) === "edit" && editorsOf(space) === 1) return lastEditor();
      space.members.delete(item);
      return json(200, detailsOf(space, user.id));
    }
    if (action === "members" && method === "POST") {
      if (!canEdit) return notAllowed();
      const userId = String(parsed["userId"]);
      if (routes.refuseMembers.has(userId)) {
        return json(400, {
          _tag: "SpaceMemberNotAddable",
          message: "Refused.",
        });
      }
      const role = parsed["role"];
      if (!isRole(role)) {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Send a role." });
      }
      if (role !== "edit" && space.members.get(userId) === "edit" && editorsOf(space) === 1) {
        return lastEditor();
      }
      space.members.set(userId, role);
      return json(200, detailsOf(space, user.id));
    }
    return answering(input, init);
  };
  return routes;
};
