/**
 * The server answers the M3 screens read, as plain types with hand-written
 * checks. The server writes them from the Effect Schemas in `@zeke/shared`
 * (`CurrentUser.ts`, `Workspaces.ts`, `Invites.ts`), which the app does not
 * bundle: React Native screens stay free of Effect. `test/wire.test.ts`
 * checks these types against the Schemas' types, so a change on either side
 * fails `pnpm typecheck`.
 *
 * Each check reads only the fields the app uses and ignores the rest, as
 * a Schema decode does; a value of the wrong type is refused.
 */

export type WorkspaceRole = "owner" | "admin" | "member" | "guest";
export type GrantableRole = "admin" | "member" | "guest";

export interface CurrentUser {
  readonly _tag: "CurrentUser";
  readonly id: string;
  readonly name: string;
  readonly email: string;
}

export interface Workspace {
  readonly _tag: "Workspace";
  readonly id: string;
  readonly name: string;
  readonly role: WorkspaceRole;
  readonly iconVersion?: number | null;
}

export interface WorkspaceList {
  readonly _tag: "WorkspaceList";
  readonly workspaces: ReadonlyArray<Workspace>;
}

export interface InvitePreview {
  readonly _tag: "InvitePreview";
  readonly workspaceName: string;
  readonly role: GrantableRole;
}

export interface AcceptedInvite {
  readonly _tag: "AcceptedInvite";
  readonly workspace: Workspace;
  readonly alreadyMember: boolean;
}

/**
 * Better Auth's answer from the code exchange. Better Auth writes it, not
 * our server code, so there is no shared Schema; see `NewSessionAnswer` in
 * the desktop app's `workspacesApi.ts`.
 */
export interface NewSession {
  readonly token: string;
  readonly user: { readonly id: string; readonly name: string; readonly email: string };
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `AccountId` in `@zeke/shared`: a Better Auth user id. */
export const accountIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

const workspaceIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const workspaceRoles: ReadonlyArray<string> = ["owner", "admin", "member", "guest"];
const grantableRoles: ReadonlyArray<string> = ["admin", "member", "guest"];

export const isWorkspaceRole = (value: unknown): value is WorkspaceRole =>
  typeof value === "string" && workspaceRoles.includes(value);

const isGrantableRole = (value: unknown): value is GrantableRole =>
  typeof value === "string" && grantableRoles.includes(value);

export const readCurrentUser = (body: unknown): CurrentUser | undefined => {
  if (!isRecord(body) || body["_tag"] !== "CurrentUser") {
    return undefined;
  }
  const { id, name, email } = body;
  if (typeof id !== "string" || typeof name !== "string" || typeof email !== "string") {
    return undefined;
  }
  return { _tag: "CurrentUser", id, name, email };
};

export const readWorkspace = (body: unknown): Workspace | undefined => {
  if (!isRecord(body) || body["_tag"] !== "Workspace") {
    return undefined;
  }
  const { id, name, role, iconVersion } = body;
  if (typeof id !== "string" || !workspaceIdPattern.test(id) || typeof name !== "string") {
    return undefined;
  }
  if (!isWorkspaceRole(role)) {
    return undefined;
  }
  if (iconVersion === undefined) {
    return { _tag: "Workspace", id, name, role };
  }
  if (iconVersion !== null && !(Number.isInteger(iconVersion) && Number(iconVersion) >= 1)) {
    return undefined;
  }
  return {
    _tag: "Workspace",
    id,
    name,
    role,
    iconVersion: iconVersion === null ? null : Number(iconVersion),
  };
};

export const readWorkspaceList = (body: unknown): WorkspaceList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "WorkspaceList") {
    return undefined;
  }
  const items: unknown = body["workspaces"];
  if (!Array.isArray(items)) {
    return undefined;
  }
  const workspaces: Array<Workspace> = [];
  for (const item of items) {
    const workspace = readWorkspace(item);
    if (workspace === undefined) {
      return undefined;
    }
    workspaces.push(workspace);
  }
  return { _tag: "WorkspaceList", workspaces };
};

export const readInvitePreview = (body: unknown): InvitePreview | undefined => {
  if (!isRecord(body) || body["_tag"] !== "InvitePreview") {
    return undefined;
  }
  const { workspaceName, role } = body;
  if (typeof workspaceName !== "string" || !isGrantableRole(role)) {
    return undefined;
  }
  return { _tag: "InvitePreview", workspaceName, role };
};

export const readAcceptedInvite = (body: unknown): AcceptedInvite | undefined => {
  if (!isRecord(body) || body["_tag"] !== "AcceptedInvite") {
    return undefined;
  }
  const workspace = readWorkspace(body["workspace"]);
  const alreadyMember = body["alreadyMember"];
  if (workspace === undefined || typeof alreadyMember !== "boolean") {
    return undefined;
  }
  return { _tag: "AcceptedInvite", workspace, alreadyMember };
};

export const readNewSession = (body: unknown): NewSession | undefined => {
  if (!isRecord(body) || !isRecord(body["user"])) {
    return undefined;
  }
  const { token } = body;
  const { id, name, email } = body["user"];
  if (typeof token !== "string" || token.length === 0) {
    return undefined;
  }
  // The id the account store keeps; one it would refuse later is refused now.
  if (typeof id !== "string" || !accountIdPattern.test(id)) {
    return undefined;
  }
  if (typeof name !== "string" || typeof email !== "string") {
    return undefined;
  }
  return { token, user: { id, name, email } };
};
