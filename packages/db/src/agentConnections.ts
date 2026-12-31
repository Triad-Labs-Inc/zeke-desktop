import { canManageConnectedAgents } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, notInArray, or, type SQL, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import { type ChannelAccess, NoChannelAccess } from "./channels.ts";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isForeignKeyViolation,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import {
  agentConnectionConversations,
  agentConnections,
  agentConnectionWorkspaces,
  oauthAccessTokens,
  oauthClients,
  oauthConsents,
  oauthRefreshTokens,
  verifications,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import {
  activeMember,
  lockEveryMemberRow,
  makeWorkspaceMember,
  NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Connections: the apps a person let into Zeke, and what each may do.
 *
 * What an agent may reach is its connection's saved settings and what the
 * person can open right now, both read on every call:
 * {@link findAgentWorkspace} is the only way to get an {@link AgentWorkspace},
 * and it reads the connection, the person's membership, the workspace's
 * switch and the connection's choice again each time. The rule for every
 * later feature: an operation for an agent takes an `AgentWorkspace` and
 * goes on with its `member`, as for the person.
 *
 * Locks: a write here takes the person's own `workspace_members` rows
 * `FOR KEY SHARE`, then the `workspaces` rows `FOR SHARE`, both in workspace
 * id order, then the connection's rows. The workspace's switch takes all its
 * member rows `FOR UPDATE`, then the `workspaces` row `FOR NO KEY UPDATE`,
 * so it waits for the approvals before it, marks what they wrote, and holds
 * up those after it. What an agent writes as the person takes its connection
 * last ({@link lockAgentWorkspace}).
 */

/** The connection has ended, or was never this person's. */
export class NoAgentConnection extends Schema.TaggedError<
  NoAgentConnection,
  { readonly brand: unique symbol }
>()("NoAgentConnection", {}) {}

/** The person did not let this connection into the workspace, or must again. */
export class AgentWorkspaceNotAllowed extends Schema.TaggedError<
  AgentWorkspaceNotAllowed,
  { readonly brand: unique symbol }
>()("AgentWorkspaceNotAllowed", {
  /** It worked there until an owner or admin turned them off, and waits for the person since. */
  mustAllowAgain: Schema.Boolean,
}) {}

/** The person does not let this connection do that, or not any more. */
export class AgentMayNot extends Schema.TaggedError<
  AgentMayNot,
  { readonly brand: unique symbol }
>()("AgentMayNot", {}) {}

/** What the person was shown when they chose is not so any more. */
export class AgentAccessChanged extends Schema.TaggedError<
  AgentAccessChanged,
  { readonly brand: unique symbol }
>()("AgentAccessChanged", {}) {}

/** An owner or admin turned connected agents off in the workspace. */
export class ConnectedAgentsTurnedOff extends Schema.TaggedError<
  ConnectedAgentsTurnedOff,
  { readonly brand: unique symbol }
>()("ConnectedAgentsTurnedOff", {}) {}

interface AgentConnectionFields {
  readonly id: string;
  readonly userId: string;
  readonly canSend: boolean;
  readonly canEdit: boolean;
  /** All the person's workspaces, those they join later too. */
  readonly allWorkspaces: boolean;
  readonly createdAt: Date;
  readonly lastUsedAt: Date | null;
  /** The app as it registered. Never show its name as it is: anyone can take any. */
  readonly app: {
    readonly clientId: string;
    readonly clientDiscoveryId: string | null;
    readonly name: string | null;
    readonly redirectUris: ReadonlyArray<string>;
  };
}

/**
 * Proof that a person's app is connected, with its settings, as our rows
 * said when it was read. Only this file builds one.
 */
class AgentConnection implements AgentConnectionFields {
  declare private readonly brand: never;

  readonly id: string;
  readonly userId: string;
  readonly canSend: boolean;
  readonly canEdit: boolean;
  readonly allWorkspaces: boolean;
  readonly createdAt: Date;
  readonly lastUsedAt: Date | null;
  readonly app: AgentConnectionFields["app"];

  constructor(fields: AgentConnectionFields) {
    this.id = fields.id;
    this.userId = fields.userId;
    this.canSend = fields.canSend;
    this.canEdit = fields.canEdit;
    this.allWorkspaces = fields.allWorkspaces;
    this.createdAt = fields.createdAt;
    this.lastUsedAt = fields.lastUsedAt;
    this.app = fields.app;
    Object.freeze(this);
  }
}

export type { AgentConnection };

/**
 * Proof that a connection may work in a workspace right now, and that its
 * person is a member there. Only {@link findAgentWorkspace} builds one.
 */
class AgentWorkspace {
  declare private readonly brand: never;

  /** Read again with this check, so its `canSend` and `canEdit` are the present ones. */
  readonly connection: AgentConnection;
  readonly member: WorkspaceMember;
  readonly name: string;

  constructor(connection: AgentConnection, member: WorkspaceMember, name: string) {
    this.connection = connection;
    this.member = member;
    this.name = name;
    Object.freeze(this);
  }
}

export type { AgentWorkspace };

const connectionColumns = {
  id: agentConnections.id,
  userId: agentConnections.userId,
  canSend: agentConnections.canSend,
  canEdit: agentConnections.canEdit,
  allWorkspaces: agentConnections.allWorkspaces,
  createdAt: agentConnections.createdAt,
  lastUsedAt: agentConnections.lastUsedAt,
  app: {
    clientId: oauthClients.clientId,
    clientDiscoveryId: oauthClients.clientDiscoveryId,
    name: oauthClients.name,
    redirectUris: oauthClients.redirectUris,
  },
};

/** What the person saved for a workspace: its own row first, else "all my workspaces". */
const allowedHere = sql<boolean>`coalesce(${agentConnectionWorkspaces.allowed}, ${agentConnections.allWorkspaces}, false)`;
const mustAllowAgainHere = sql<boolean>`${agentConnectionWorkspaces.allowed} is false`;

const readConnection = (db: EffectPgDatabase | Transaction, which: SQL | undefined) =>
  db
    .select(connectionColumns)
    .from(agentConnections)
    .innerJoin(oauthClients, eq(oauthClients.clientId, agentConnections.clientId))
    .where(which)
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => (row === undefined ? undefined : new AgentConnection(row))),
    );

/** One of the person's connections, by its id: another person's id finds nothing. */
export const findAgentConnection = (input: {
  readonly connectionId: string;
  readonly userId: string;
}): Effect.Effect<AgentConnection, NoAgentConnection | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.connectionId)) {
      return yield* new NoAgentConnection();
    }
    const found = yield* readConnection(
      drizzleOf(yield* Database),
      and(eq(agentConnections.id, input.connectionId), eq(agentConnections.userId, input.userId)),
    );
    return found ?? (yield* new NoAgentConnection());
  }).pipe(Effect.withSpan("findAgentConnection"));

/** The person's connection to an app, while they have one. */
export const findAgentConnectionToApp = (input: {
  readonly userId: string;
  readonly clientId: string;
}): Effect.Effect<AgentConnection | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    return yield* readConnection(
      drizzleOf(yield* Database),
      and(eq(agentConnections.userId, input.userId), eq(agentConnections.clientId, input.clientId)),
    );
  }).pipe(Effect.withSpan("findAgentConnectionToApp"));

/**
 * The live connection an access token belongs to, and the scopes it was
 * given. `resource` is what the token must be for. The browser session it
 * was approved in does not matter: signing out leaves agents connected.
 */
export const findAgentConnectionByToken = (input: {
  /** The token's hash as Better Auth stores it, never the token. */
  readonly tokenHash: string;
  readonly resource: string;
}): Effect.Effect<
  { readonly connection: AgentConnection; readonly scopes: ReadonlyArray<string> },
  NoAgentConnection | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ ...connectionColumns, scopes: oauthAccessTokens.scopes })
      .from(oauthAccessTokens)
      .innerJoin(
        agentConnections,
        and(
          eq(agentConnections.id, oauthAccessTokens.referenceId),
          eq(agentConnections.userId, oauthAccessTokens.userId),
          eq(agentConnections.clientId, oauthAccessTokens.clientId),
        ),
      )
      .innerJoin(oauthClients, eq(oauthClients.clientId, agentConnections.clientId))
      .where(
        and(
          eq(oauthAccessTokens.token, input.tokenHash),
          sql`${oauthAccessTokens.expiresAt} > now()`,
          sql`${oauthAccessTokens.revoked} is null`,
          sql`${input.resource} = any(${oauthAccessTokens.resources})`,
          sql`${oauthClients.disabled} is not true`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new NoAgentConnection();
    }
    const { scopes, ...fields } = row;
    return { connection: new AgentConnection(fields), scopes };
  }).pipe(Effect.withSpan("findAgentConnectionByToken"));

/** Notes that the connection was just used, at most once a minute. */
export const noteAgentConnectionUsed = (
  connection: AgentConnection,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(agentConnections)
      .set({ lastUsedAt: sql`now()` })
      .where(
        and(
          eq(agentConnections.id, connection.id),
          eq(agentConnections.userId, connection.userId),
          sql`(${agentConnections.lastUsedAt} is null or ${agentConnections.lastUsedAt} < now() - interval '1 minute')`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("noteAgentConnectionUsed"));

/** One of a person's workspaces, as they choose where an agent may work. */
export interface WorkspaceForAgent {
  readonly id: string;
  readonly name: string;
  /** An owner or admin turned connected agents off there: nothing works, whatever is saved. */
  readonly turnedOff: boolean;
  /** What is saved for the connection. It works there only when this holds and `turnedOff` does not. */
  readonly allowed: boolean;
  /** It was allowed there until an owner or admin turned them off: only the person may allow it again. */
  readonly mustAllowAgain: boolean;
}

const workspaceForAgentColumns = {
  id: workspaces.id,
  name: workspaces.name,
  turnedOff: sql<boolean>`not ${workspaces.connectedAgentsEnabled}`,
  allowed: allowedHere,
  mustAllowAgain: mustAllowAgainHere,
};

const readWorkspacesForAgent = (
  db: EffectPgDatabase | Transaction,
  input: { readonly userId: string; readonly connection: AgentConnection | undefined },
) =>
  db
    .select(workspaceForAgentColumns)
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .leftJoin(
      agentConnections,
      and(
        eq(agentConnections.userId, workspaceMembers.userId),
        eq(agentConnections.id, input.connection?.id ?? ""),
      ),
    )
    .leftJoin(
      agentConnectionWorkspaces,
      and(
        eq(agentConnectionWorkspaces.connectionId, agentConnections.id),
        eq(agentConnectionWorkspaces.workspaceId, workspaces.id),
      ),
    )
    .where(and(eq(workspaceMembers.userId, input.userId), activeMember))
    .orderBy(asc(workspaces.createdAt), asc(workspaces.id))
    .pipe(Effect.mapError(toDatabaseError));

/**
 * All the person's present workspaces, oldest first, with what `connection`
 * is allowed there; nothing is allowed without one.
 */
export const listWorkspacesForAgent = (input: {
  readonly userId: string;
  readonly connection: AgentConnection | undefined;
}): Effect.Effect<ReadonlyArray<WorkspaceForAgent>, DatabaseError, Database> =>
  Effect.gen(function* () {
    return yield* readWorkspacesForAgent(drizzleOf(yield* Database), input);
  }).pipe(Effect.withSpan("listWorkspacesForAgent"));

/** {@link listWorkspacesForAgent} for a call of the connection itself, unless it ended. */
export const listWorkspacesOfAgent = (
  connection: AgentConnection,
): Effect.Effect<ReadonlyArray<WorkspaceForAgent>, NoAgentConnection | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const { userId } = connection;
    const listed = yield* readWorkspacesForAgent(drizzle, { userId, connection });
    // After the list, so one that ended while it was read is told apart from one with nothing.
    const [live] = yield* drizzle
      .select({ id: agentConnections.id })
      .from(agentConnections)
      .where(and(eq(agentConnections.id, connection.id), eq(agentConnections.userId, userId)))
      .pipe(Effect.mapError(toDatabaseError));
    return live === undefined ? yield* new NoAgentConnection() : listed;
  }).pipe(Effect.withSpan("listWorkspacesOfAgent"));

const placesOf = (shown: ReadonlyArray<WorkspaceForAgent>) =>
  shown.map((one) => `${one.id}:${one.turnedOff ? "off" : one.allowed ? "yes" : "no"}`);

/**
 * What a page shows of a connection, in one line to compare. A
 * choice made on a page is saved only while this is unchanged, so a page
 * left open cannot undo an admin's off and on, or a change made elsewhere.
 */
export const agentAccessSeen = (
  connection: AgentConnection | undefined,
  shown: ReadonlyArray<WorkspaceForAgent>,
) =>
  [
    connection === undefined
      ? "new"
      : `${connection.id}:${connection.canSend}:${connection.canEdit}:${connection.allWorkspaces}`,
    ...placesOf(shown),
  ].join(" ");

/**
 * The part of {@link agentAccessSeen} that says where the connection works.
 * Turning on sending or editing gives it in all of those places, so it is
 * saved only while they are the ones the person was shown. The other switch
 * is left out: two switches turned one after the other are no conflict.
 */
export const agentPlacesSeen = (
  connection: AgentConnection,
  shown: ReadonlyArray<WorkspaceForAgent>,
) => [`${connection.allWorkspaces}`, ...placesOf(shown)].join(" ");

/** The person's connections, last used first; exported for the plan test. */
export const agentConnectionsQuery = (db: EffectPgDatabase | Transaction, userId: string) =>
  db
    .select(connectionColumns)
    .from(agentConnections)
    .innerJoin(oauthClients, eq(oauthClients.clientId, agentConnections.clientId))
    .where(eq(agentConnections.userId, userId))
    .orderBy(
      sql`coalesce(${agentConnections.lastUsedAt}, ${agentConnections.createdAt}) desc`,
      asc(agentConnections.id),
    );

/** Every app the person has connected, last used first, each with {@link listWorkspacesForAgent}. */
export const listAgentConnections = (
  userId: string,
): Effect.Effect<
  ReadonlyArray<{
    readonly connection: AgentConnection;
    readonly workspaces: ReadonlyArray<WorkspaceForAgent>;
  }>,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* agentConnectionsQuery(drizzle, userId).pipe(
      Effect.mapError(toDatabaseError),
    );
    if (rows.length === 0) {
      return [];
    }
    const places = yield* drizzle
      .select({ connectionId: agentConnections.id, ...workspaceForAgentColumns })
      .from(agentConnections)
      .innerJoin(workspaceMembers, eq(workspaceMembers.userId, agentConnections.userId))
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .leftJoin(
        agentConnectionWorkspaces,
        and(
          eq(agentConnectionWorkspaces.connectionId, agentConnections.id),
          eq(agentConnectionWorkspaces.workspaceId, workspaces.id),
        ),
      )
      .where(and(eq(agentConnections.userId, userId), activeMember))
      .orderBy(asc(workspaces.createdAt), asc(workspaces.id))
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => ({
      connection: new AgentConnection(row),
      workspaces: places
        .filter((place) => place.connectionId === row.id)
        .map(({ id, name, turnedOff, allowed, mustAllowAgain }) => ({
          id,
          name,
          turnedOff,
          allowed,
          mustAllowAgain,
        })),
    }));
  }).pipe(Effect.withSpan("listAgentConnections"));

const readAgentWorkspace = (
  db: EffectPgDatabase | Transaction,
  connection: AgentConnection,
  workspaceId: string,
) =>
  Effect.gen(function* () {
    if (!uuidShape.test(workspaceId)) {
      return yield* new NotAWorkspaceMember();
    }
    const [row] = yield* db
      .select({
        ...connectionColumns,
        role: workspaceMembers.role,
        name: workspaces.name,
        enabled: workspaces.connectedAgentsEnabled,
        allowed: allowedHere,
        mustAllowAgain: mustAllowAgainHere,
      })
      .from(agentConnections)
      .innerJoin(oauthClients, eq(oauthClients.clientId, agentConnections.clientId))
      .leftJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.userId, agentConnections.userId),
          eq(workspaceMembers.workspaceId, workspaceId),
          activeMember,
        ),
      )
      .leftJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .leftJoin(
        agentConnectionWorkspaces,
        and(
          eq(agentConnectionWorkspaces.connectionId, agentConnections.id),
          eq(agentConnectionWorkspaces.workspaceId, workspaces.id),
        ),
      )
      .where(
        and(eq(agentConnections.id, connection.id), eq(agentConnections.userId, connection.userId)),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new NoAgentConnection();
    }
    const { role, name, enabled, allowed, mustAllowAgain, ...fields } = row;
    if (role === null || name === null) {
      return yield* new NotAWorkspaceMember();
    }
    if (enabled !== true) {
      return yield* new ConnectedAgentsTurnedOff();
    }
    if (!allowed) {
      return yield* new AgentWorkspaceNotAllowed({ mustAllowAgain });
    }
    return new AgentWorkspace(
      new AgentConnection(fields),
      makeWorkspaceMember({ workspaceId, userId: connection.userId, role }),
      name,
    );
  });

/**
 * The check every call of an agent starts with, for the workspace it names.
 * Fails, in this order, when the connection has ended, the person is not a
 * member (as `findWorkspaceMember` decides), an admin turned connected
 * agents off, or the person has not allowed it there.
 */
export const findAgentWorkspace = (
  connection: AgentConnection,
  workspaceId: string,
): Effect.Effect<
  AgentWorkspace,
  | NoAgentConnection
  | NotAWorkspaceMember
  | ConnectedAgentsTurnedOff
  | AgentWorkspaceNotAllowed
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    return yield* readAgentWorkspace(drizzleOf(yield* Database), connection, workspaceId);
  }).pipe(Effect.withSpan("findAgentWorkspace"));

/**
 * {@link findAgentWorkspace} again, inside a write the agent makes as the
 * person, and whether it may `canSend` or `canEdit`. What it finds stays so
 * until the transaction ends: the connection's row is locked here, and the
 * admin's switch waits for the person's member row, which the caller must
 * have locked `FOR UPDATE`. `index.ts` does not export it.
 */
export const lockAgentWorkspace = (
  tx: Transaction,
  { connection, member }: AgentWorkspace,
  need: "canSend" | "canEdit",
) =>
  Effect.gen(function* () {
    // A statement of its own: the next one then reads what this one waited for.
    yield* tx
      .select({ id: agentConnections.id })
      .from(agentConnections)
      .where(
        and(eq(agentConnections.id, connection.id), eq(agentConnections.userId, connection.userId)),
      )
      .for("share")
      .pipe(Effect.mapError(toDatabaseError));
    const present = yield* readAgentWorkspace(tx, connection, member.workspaceId);
    yield* present.connection[need] ? Effect.void : new AgentMayNot();
  });

/** What a person chose on the approval page. */
export interface AgentChoice {
  /** The ids of the ones they picked, or `all`, with those they join later. */
  readonly workspaces: "all" | ReadonlyArray<string>;
  readonly canSend: boolean;
  readonly canEdit: boolean;
}

/** Locks the person's memberships, then those workspaces; answers where agents may work. */
const lockWorkspacesForAgents = (tx: Transaction, userId: string) =>
  Effect.gen(function* () {
    const memberships = yield* tx
      .select({ workspaceId: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.userId, userId), activeMember))
      .orderBy(asc(workspaceMembers.workspaceId))
      .for("key share")
      .pipe(Effect.mapError(toDatabaseError));
    const rows = yield* tx
      .select({ id: workspaces.id, enabled: workspaces.connectedAgentsEnabled })
      .from(workspaces)
      .where(
        inArray(
          workspaces.id,
          memberships.map((row) => row.workspaceId),
        ),
      )
      .orderBy(asc(workspaces.id))
      .for("share")
      .pipe(Effect.mapError(toDatabaseError));
    return new Set(rows.filter((row) => row.enabled).map((row) => row.id));
  });

const closeConversationsOutside = (
  tx: Transaction,
  connectionId: string,
  workspaceIds: ReadonlyArray<string>,
) =>
  tx
    .delete(agentConnectionConversations)
    .where(
      and(
        eq(agentConnectionConversations.connectionId, connectionId),
        notInArray(agentConnectionConversations.workspaceId, [...workspaceIds]),
      ),
    )
    .pipe(Effect.mapError(toDatabaseError));

/**
 * The person's connection to the app, if any, and where agents may work,
 * with the rows locked until the transaction ends.
 */
const lockAccess = (
  tx: Transaction,
  input: { readonly userId: string; readonly clientId: string },
) =>
  Effect.gen(function* () {
    const { userId, clientId } = input;
    const theirs = and(
      eq(agentConnections.userId, userId),
      eq(agentConnections.clientId, clientId),
    );
    const enabled = yield* lockWorkspacesForAgents(tx, userId);
    // Every change of a connection's settings or workspaces waits for this one.
    yield* tx
      .select({ id: agentConnections.id })
      .from(agentConnections)
      .where(theirs)
      .for("no key update")
      .pipe(Effect.mapError(toDatabaseError));
    const connection = yield* readConnection(tx, theirs);
    const present = yield* readWorkspacesForAgent(tx, { userId, connection });
    return { connection, enabled, present };
  });

/**
 * {@link lockAccess}, failing with {@link AgentAccessChanged} unless what
 * the person was shown ({@link agentAccessSeen}) is still so.
 */
const lockAccessAsSeen = (
  tx: Transaction,
  input: { readonly userId: string; readonly clientId: string; readonly seen: string },
) =>
  Effect.gen(function* () {
    const { connection, enabled, present } = yield* lockAccess(tx, input);
    if (agentAccessSeen(connection, present) !== input.seen) {
      return yield* new AgentAccessChanged();
    }
    return { connection, enabled };
  });

/**
 * Saves what the person approved: a new connection, or, while the app is
 * connected already, that one's new settings.
 *
 * Fails with {@link AgentAccessChanged}, and saves nothing, unless `seen`
 * ({@link agentAccessSeen}) is still so. Of two first approvals at once,
 * one is therefore refused. Fails with
 * {@link AgentWorkspaceNotAllowed}, and saves nothing either, when no
 * workspace was picked, or one of them is not the person's or has connected
 * agents turned off by now. Choosing `all` allows again each workspace
 * where they are on. Where they are off nothing needs marking: turning them
 * on does ({@link setConnectedAgentsEnabled}). A workspace to be allowed
 * again that the person cannot open now, as a guest whose access ended,
 * stays so: they were not asked about it. DMs stay open only in workspaces
 * still chosen.
 */
export const saveAgentConnection = (input: {
  readonly userId: string;
  readonly clientId: string;
  readonly choice: AgentChoice;
  /** What the person was shown when they chose. */
  readonly seen: string;
}): Effect.Effect<
  AgentConnection,
  AgentAccessChanged | AgentWorkspaceNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const { userId, clientId, choice, seen } = input;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { connection: before, enabled } = yield* lockAccessAsSeen(tx, {
          userId,
          clientId,
          seen,
        });
        const picked = choice.workspaces === "all" ? undefined : [...new Set(choice.workspaces)];
        if (
          picked !== undefined &&
          (picked.length === 0 || !picked.every((id) => enabled.has(id)))
        ) {
          return yield* new AgentWorkspaceNotAllowed({ mustAllowAgain: false });
        }
        // First, so the sweep of unapproved apps leaves this one.
        yield* tx
          .update(oauthClients)
          .set({ approvedAt: sql`now()` })
          .where(and(eq(oauthClients.clientId, clientId), sql`${oauthClients.approvedAt} is null`))
          .pipe(Effect.mapError(toDatabaseError));
        const settings = {
          canSend: choice.canSend,
          canEdit: choice.canEdit,
          allWorkspaces: picked === undefined,
        };
        const [saved] = yield* (
          before === undefined
            ? tx
                .insert(agentConnections)
                .values({ userId, clientId, ...settings })
                .onConflictDoNothing({
                  target: [agentConnections.userId, agentConnections.clientId],
                })
                .returning({ id: agentConnections.id })
            : tx
                .update(agentConnections)
                .set(settings)
                .where(eq(agentConnections.id, before.id))
                .returning({ id: agentConnections.id })
        ).pipe(Effect.mapError(toDatabaseError));
        if (saved === undefined) {
          // Another first approval was saved since it was read.
          return yield* new AgentAccessChanged();
        }
        yield* tx
          .delete(agentConnectionWorkspaces)
          .where(
            and(
              eq(agentConnectionWorkspaces.connectionId, saved.id),
              or(
                agentConnectionWorkspaces.allowed,
                inArray(agentConnectionWorkspaces.workspaceId, [...enabled]),
              ),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (picked !== undefined) {
          yield* tx
            .insert(agentConnectionWorkspaces)
            .values(
              picked.map((workspaceId) => ({
                connectionId: saved.id,
                workspaceId,
                userId,
                allowed: true,
              })),
            )
            .pipe(Effect.mapError(toDatabaseError));
          yield* closeConversationsOutside(tx, saved.id, picked);
        }
        const connection = yield* readConnection(tx, eq(agentConnections.id, saved.id));
        if (connection === undefined) {
          return yield* Effect.die(new Error("A saved connection has no app."));
        }
        return connection;
      }),
    );
  }).pipe(Effect.withSpan("saveAgentConnection"));

/**
 * Turns on what a connected app asked for on top, where it works now. Fails
 * with {@link AgentAccessChanged}, and changes nothing, unless `seen`
 * ({@link agentAccessSeen}) is still so: the page named those workspaces.
 */
export const allowAgentMore = (
  connection: AgentConnection,
  input: {
    readonly more: { readonly canSend?: true; readonly canEdit?: true };
    readonly seen: string;
  },
): Effect.Effect<void, AgentAccessChanged | DatabaseError, Database> =>
  Effect.gen(function* () {
    const { more, seen } = input;
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { userId, app } = connection;
        yield* lockAccessAsSeen(tx, { userId, clientId: app.clientId, seen });
        if (more.canSend === true || more.canEdit === true) {
          yield* tx
            .update(agentConnections)
            .set(more)
            .where(and(eq(agentConnections.id, connection.id), eq(agentConnections.userId, userId)))
            .pipe(Effect.mapError(toDatabaseError));
        }
      }),
    );
  }).pipe(Effect.withSpan("allowAgentMore"));

/**
 * Turns sending or editing on or off; what is left out stays. Turning one on
 * fails with {@link AgentAccessChanged}, and changes nothing, unless the
 * connection still works only where the person was shown
 * (`placesSeen`, {@link agentPlacesSeen}). Turning off always goes through.
 */
export const setAgentConnectionAccess = (
  connection: AgentConnection,
  access:
    | { readonly canSend?: false; readonly canEdit?: false }
    | {
        readonly canSend?: boolean | undefined;
        readonly canEdit?: boolean | undefined;
        readonly placesSeen: string;
      },
): Effect.Effect<
  AgentConnection,
  AgentAccessChanged | NoAgentConnection | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const { canSend, canEdit } = access;
    const drizzle = drizzleOf(yield* Database);
    const theirs = and(
      eq(agentConnections.id, connection.id),
      eq(agentConnections.userId, connection.userId),
    );
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        if (canSend === true || canEdit === true) {
          const { connection: locked, present } = yield* lockAccess(tx, {
            userId: connection.userId,
            clientId: connection.app.clientId,
          });
          if (locked === undefined || locked.id !== connection.id) {
            return yield* new NoAgentConnection();
          }
          const placesSeen = "placesSeen" in access ? access.placesSeen : undefined;
          if (agentPlacesSeen(locked, present) !== placesSeen) {
            return yield* new AgentAccessChanged();
          }
        }
        if (canSend !== undefined || canEdit !== undefined) {
          yield* tx
            .update(agentConnections)
            .set({
              ...(canSend === undefined ? {} : { canSend }),
              ...(canEdit === undefined ? {} : { canEdit }),
            })
            .where(theirs)
            .pipe(Effect.mapError(toDatabaseError));
        }
        return (yield* readConnection(tx, theirs)) ?? (yield* new NoAgentConnection());
      }),
    );
  }).pipe(Effect.withSpan("setAgentConnectionAccess"));

/**
 * Changes where a connection works, and nothing else. `workspaces` left out
 * keeps the choice. A workspace that must be allowed again is, only when
 * `allowAgain` names it: picking it without that fails, since the person was
 * not shown it had been taken out, and `all` leaves it out.
 *
 * Fails with {@link AgentAccessChanged}, and changes nothing, unless `seen`
 * ({@link agentAccessSeen}) is still so, and with
 * {@link AgentWorkspaceNotAllowed}, and changes nothing either, when a
 * workspace named is not the person's or has connected agents turned off by
 * now, or none is picked. DMs stay open only in workspaces still chosen.
 */
export const setAgentConnectionWorkspaces = (
  connection: AgentConnection,
  choice: {
    readonly workspaces?: AgentChoice["workspaces"];
    readonly allowAgain: ReadonlyArray<string>;
    /** What the person was shown when they chose. */
    readonly seen: string;
  },
): Effect.Effect<void, AgentAccessChanged | AgentWorkspaceNotAllowed | DatabaseError, Database> =>
  Effect.gen(function* () {
    const { id: connectionId, userId } = connection;
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { enabled } = yield* lockAccessAsSeen(tx, {
          userId,
          clientId: connection.app.clientId,
          seen: choice.seen,
        });
        const { workspaces: chosen, allowAgain } = choice;
        const picked = chosen === undefined || chosen === "all" ? undefined : [...new Set(chosen)];
        if (
          picked?.length === 0 ||
          ![...(picked ?? []), ...allowAgain].every((id) => enabled.has(id))
        ) {
          return yield* new AgentWorkspaceNotAllowed({ mustAllowAgain: false });
        }
        const rowsOf = (which: SQL | undefined) =>
          and(eq(agentConnectionWorkspaces.connectionId, connectionId), which);
        yield* tx
          .update(agentConnectionWorkspaces)
          .set({ allowed: true })
          .where(rowsOf(inArray(agentConnectionWorkspaces.workspaceId, [...allowAgain])))
          .pipe(Effect.mapError(toDatabaseError));
        if (chosen === undefined) {
          return undefined;
        }
        yield* tx
          .update(agentConnections)
          .set({ allWorkspaces: picked === undefined })
          .where(and(eq(agentConnections.id, connectionId), eq(agentConnections.userId, userId)))
          .pipe(Effect.mapError(toDatabaseError));
        yield* tx
          .delete(agentConnectionWorkspaces)
          .where(rowsOf(eq(agentConnectionWorkspaces.allowed, true)))
          .pipe(Effect.mapError(toDatabaseError));
        if (picked === undefined) {
          return undefined;
        }
        const added = yield* (
          tx
            .insert(agentConnectionWorkspaces)
            .values(
              picked.map((workspaceId) => ({ connectionId, workspaceId, userId, allowed: true })),
            )
            // Only one that must be allowed again is still there.
            .onConflictDoNothing()
            .returning({ workspaceId: agentConnectionWorkspaces.workspaceId })
            .pipe(Effect.mapError(toDatabaseError))
        );
        if (added.length < picked.length) {
          return yield* new AgentWorkspaceNotAllowed({ mustAllowAgain: false });
        }
        return yield* closeConversationsOutside(tx, connectionId, picked);
      }),
    );
  }).pipe(Effect.withSpan("setAgentConnectionWorkspaces"));

/** Better Auth keeps an unused code's connection only inside its JSON. */
const isCodeOf = (connection: AgentConnection) =>
  sql`strpos(${verifications.value}, ${connection.id}) > 0`;

const deleteConnection = (tx: Transaction, connection: AgentConnection) =>
  Effect.gen(function* () {
    yield* tx
      .delete(agentConnections)
      .where(
        and(eq(agentConnections.id, connection.id), eq(agentConnections.userId, connection.userId)),
      )
      .pipe(Effect.mapError(toDatabaseError));
    // One that slips past still gets no token: the tokens' foreign key refuses it.
    yield* tx
      .delete(verifications)
      .where(isCodeOf(connection))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Takes back a connection whose approval could not be finished: for the call
 * whose {@link saveAgentConnection} made it. Another approval of the same
 * app may have finished on it meanwhile, so it stays once anything was
 * consented to or issued for it. Its row is locked first: writing any of
 * those takes a share lock on it, so they are seen, or fail after.
 */
export const undoNewAgentConnection = (
  connection: AgentConnection,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* tx
          .select({ id: agentConnections.id })
          .from(agentConnections)
          .where(eq(agentConnections.id, connection.id))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        const { rows } = yield* tx
          .execute<{ readonly is_used: boolean }>(
            sql`select exists (select 1 from ${oauthConsents} where ${oauthConsents.referenceId} = ${connection.id})
              or exists (select 1 from ${oauthRefreshTokens} where ${oauthRefreshTokens.referenceId} = ${connection.id})
              or exists (select 1 from ${oauthAccessTokens} where ${oauthAccessTokens.referenceId} = ${connection.id})
              or exists (select 1 from ${verifications} where ${isCodeOf(connection)}) as is_used`,
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (rows[0]?.is_used === false) {
          yield* deleteConnection(tx, connection);
        }
      }),
    );
  }).pipe(Effect.withSpan("undoNewAgentConnection"));

/**
 * Disconnects the app. Its tokens, consents, workspaces and opened DMs go
 * with the row (foreign keys), and a code it has not used yet with them.
 * Ending one that has ended changes nothing.
 */
export const endAgentConnection = (
  connection: AgentConnection,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) => deleteConnection(tx, connection));
  }).pipe(Effect.withSpan("endAgentConnection"));

/** For tests only: approves as from a page opened just now. */
export const connectAgentForTests = (input: {
  readonly userId: string;
  readonly clientId: string;
  readonly choice: AgentChoice;
}) =>
  Effect.gen(function* () {
    const connection = yield* findAgentConnectionToApp(input);
    const shown = yield* listWorkspacesForAgent({ userId: input.userId, connection });
    return yield* saveAgentConnection({ ...input, seen: agentAccessSeen(connection, shown) });
  });

/**
 * Turns connected agents on or off for the member's workspace: owners and
 * admins (`canManageConnectedAgents`, asked of the actor's row as it is
 * once locked). Either way each member's connections must be allowed there
 * again, those to all their workspaces too, and the DMs opened there are
 * closed. Marking them when turning on as well covers who joined or
 * connected while it was off. Setting what is set already changes nothing.
 *
 * `peopleSeen` is how many people the admin was told would be stopped
 * ({@link readConnectedAgentsSetting}): turning off fails with
 * {@link AgentAccessChanged}, and changes nothing, once there are more.
 */
export const setConnectedAgentsEnabled = (
  member: WorkspaceMember,
  enabled: boolean,
  { peopleSeen }: { readonly peopleSeen?: number } = {},
): Effect.Effect<
  { readonly changed: boolean },
  AgentAccessChanged | WorkspaceRoleNotAllowed | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const { workspaceId } = member;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // Everyone's, before the workspace: the rows written below lock them too.
        const members = yield* lockEveryMemberRow(tx, workspaceId);
        const actor = members.find((row) => row.userId === member.userId);
        if (actor === undefined || !actor.isActive) {
          return yield* new NotAWorkspaceMember();
        }
        if (!canManageConnectedAgents(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (!enabled && peopleSeen !== undefined) {
          // Nobody can start using one meanwhile: that takes their member row.
          const present = yield* readSetting(tx, workspaceId);
          if (present !== undefined && present.people > peopleSeen) {
            return yield* new AgentAccessChanged();
          }
        }
        const changed = yield* tx
          .update(workspaces)
          .set({ connectedAgentsEnabled: enabled })
          .where(
            and(eq(workspaces.id, workspaceId), eq(workspaces.connectedAgentsEnabled, !enabled)),
          )
          .returning({ id: workspaces.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (changed.length === 0) {
          return { changed: false };
        }
        yield* tx
          .execute(
            sql`insert into ${agentConnectionWorkspaces} (connection_id, workspace_id, user_id, allowed)
              select connection.id, person.workspace_id, person.user_id, false
              from ${workspaceMembers} as person
              join ${agentConnections} as connection on connection.user_id = person.user_id
              where person.workspace_id = ${workspaceId}::uuid
                -- Where it never worked there is nothing to allow again.
                and (connection.all_workspaces or exists (
                  select 1 from ${agentConnectionWorkspaces} as place
                  where place.connection_id = connection.id
                    and place.workspace_id = person.workspace_id
                ))
                -- Not someone who joined since: their row is not locked.
                and ${inArray(
                  sql`person.user_id`,
                  members.map((row) => row.userId),
                )}
              order by person.user_id, connection.id
              for key share of connection
              on conflict (connection_id, workspace_id) do update set allowed = false`,
          )
          .pipe(Effect.mapError(toDatabaseError));
        yield* tx
          .delete(agentConnectionConversations)
          .where(eq(agentConnectionConversations.workspaceId, workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        return { changed: true };
      }),
    );
  }).pipe(Effect.withSpan("setConnectedAgentsEnabled"));

const readSetting = (db: EffectPgDatabase | Transaction, workspaceId: string) =>
  db
    .select({
      enabled: workspaces.connectedAgentsEnabled,
      people: sql<number>`(count(distinct ${agentConnections.userId}) filter (where ${workspaces.connectedAgentsEnabled} and ${allowedHere}))::int`,
    })
    .from(workspaces)
    .leftJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, workspaces.id), activeMember))
    .leftJoin(agentConnections, eq(agentConnections.userId, workspaceMembers.userId))
    .leftJoin(
      agentConnectionWorkspaces,
      and(
        eq(agentConnectionWorkspaces.connectionId, agentConnections.id),
        eq(agentConnectionWorkspaces.workspaceId, workspaces.id),
      ),
    )
    .where(eq(workspaces.id, workspaceId))
    .groupBy(workspaces.id)
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row),
    );

/**
 * The workspace's switch, for its owners and admins, and how many people
 * have an agent that works there: only the number, never who or which.
 */
export const readConnectedAgentsSetting = (
  member: WorkspaceMember,
): Effect.Effect<
  { readonly enabled: boolean; readonly people: number },
  WorkspaceRoleNotAllowed | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canManageConnectedAgents(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    const row = yield* readSetting(drizzle, member.workspaceId);
    return row ?? (yield* new NotAWorkspaceMember());
  }).pipe(Effect.withSpan("readConnectedAgentsSetting"));

/**
 * Opens one conversation to the connection, or closes it. Only one the
 * person is in, in a workspace the connection reaches now; anything else
 * fails with {@link NoChannelAccess} or the workspace's own error. The
 * other people in it are not told.
 */
export const setAgentConversationOpen = (
  workspace: AgentWorkspace,
  access: ChannelAccess,
  open: boolean,
): Effect.Effect<
  void,
  Effect.Error<ReturnType<typeof findAgentWorkspace>> | NoChannelAccess,
  Database
> =>
  Effect.gen(function* () {
    const { connection, member } = workspace;
    if (
      access.kind !== "conversation" ||
      !access.isInChannel ||
      access.userId !== member.userId ||
      access.workspaceId !== member.workspaceId
    ) {
      return yield* new NoChannelAccess();
    }
    const row = {
      connectionId: connection.id,
      channelId: access.channelId,
      workspaceId: access.workspaceId,
      userId: access.userId,
    };
    const drizzle = drizzleOf(yield* Database);
    if (!open) {
      return yield* drizzle
        .delete(agentConnectionConversations)
        .where(
          and(
            eq(agentConnectionConversations.connectionId, row.connectionId),
            eq(agentConnectionConversations.channelId, row.channelId),
            eq(agentConnectionConversations.userId, row.userId),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
    }
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockWorkspacesForAgents(tx, row.userId);
        yield* readAgentWorkspace(tx, connection, row.workspaceId);
        yield* tx
          .insert(agentConnectionConversations)
          .values(row)
          .onConflictDoNothing()
          .pipe(
            Effect.mapError(toDatabaseError),
            Effect.mapError((error) =>
              // What was read above went away before the insert.
              isForeignKeyViolation(error, "agent_connection_conversations_connection_fkey")
                ? new NoAgentConnection()
                : isForeignKeyViolation(
                      error,
                      "agent_connection_conversations_channel_member_fkey",
                    ) || isForeignKeyViolation(error, "agent_connection_conversations_channel_fkey")
                  ? new NoChannelAccess()
                  : error,
            ),
          );
      }),
    );
  }).pipe(Effect.withSpan("setAgentConversationOpen"));

/** The ids of the conversations open to the connection in this workspace. */
export const listOpenAgentConversations = (
  workspace: AgentWorkspace,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ channelId: agentConnectionConversations.channelId })
      .from(agentConnectionConversations)
      .where(
        and(
          eq(agentConnectionConversations.connectionId, workspace.connection.id),
          eq(agentConnectionConversations.workspaceId, workspace.member.workspaceId),
          eq(agentConnectionConversations.userId, workspace.member.userId),
        ),
      )
      .orderBy(asc(agentConnectionConversations.channelId))
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.channelId);
  }).pipe(Effect.withSpan("listOpenAgentConversations"));
