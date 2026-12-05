import {
  grantsBotChannelCreate,
  grantsSharedChannelBotScopes,
  grantsSharedChannelInvite,
  grantsUserChannelCreate,
} from "@zeke/shared/slackSharedChannels";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { ChannelNameInUse, type ChannelOfMember, readChannel } from "../channels.ts";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  toDatabaseError,
} from "../Database.ts";
import { latestSequenceOf } from "../latestSequence.ts";
import {
  channelMembers,
  channels,
  type ChannelVisibility,
  slackAccounts,
  slackAutoSyncs,
  slackChannelMembers,
  slackChannels,
  slackLinks,
  slackSharedInvites,
  slackWorkspaces,
} from "../schema.ts";
import {
  lockActor,
  type NotAWorkspaceMember,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "../workspaces.ts";
import { candidateNames, emptyChannelBoundary } from "./slackLinks.ts";
import { lockSlackOf } from "./slackLock.ts";

/**
 * Database rules and state transitions for creating Slack Connect shared
 * channels from Zeke (`slack_workspaces.allow_shared_channels`,
 * `slack_shared_invites`).
 *
 * Lock order: `slack_shared_invites` sits at step 12b (after `slack_links`
 * (12), since `link_id` references `slack_links.id`, under `lockSlackOf`).
 */

/** The workspace is not connected to Slack. */
export class SlackSharedNotConnected extends Schema.TaggedError<
  SlackSharedNotConnected,
  { readonly brand: unique symbol }
>()("SlackSharedNotConnected", {}) {}

/** Shared channels (Slack Connect) are turned off for this workspace. */
export class SlackSharedNotEnabled extends Schema.TaggedError<
  SlackSharedNotEnabled,
  { readonly brand: unique symbol }
>()("SlackSharedNotEnabled", {}) {}

/**
 * The Zeke Sync bot is not ready or lacks the required Slack Connect scopes
 * (or neither the admin's account nor the bot has channel-creation scope).
 */
export class SlackSharedMissingScopes extends Schema.TaggedError<
  SlackSharedMissingScopes,
  { readonly brand: unique symbol }
>()("SlackSharedMissingScopes", {}) {}

/** Pre-flight facts verified before calling Slack to create & invite a shared channel. */
export interface PreparedSlackSharedChannel {
  readonly slackTeamId: string;
  readonly botUserId: string;
  readonly botScopes: string;
  /** Whether the Zeke Sync bot can create a channel of the requested visibility as fallback. */
  readonly botCanCreate: boolean;
  /**
   * The acting admin's connected Slack account on the connected team, if it
   * has the scope to create a channel of the requested visibility (and invite
   * the bot for private channels); `null` when Zeke Sync fallback must create.
   */
  readonly adminCreator: { readonly slackUserId: string; readonly scopes: string } | null;
}

/** The newly created and linked Zeke channel after Slack Connect invite succeeds. */
export interface SlackSharedChannelLinkMade {
  readonly channel: ChannelOfMember;
  readonly linkId: string;
  readonly channelId: string;
  readonly visibility: ChannelVisibility;
  readonly addedUserIds: ReadonlyArray<string>;
}

/**
 * Owners and admins turn Slack Connect shared channels on or off for the
 * workspace (`PUT /api/workspaces/:id/slack/shared-channels`).
 * Turning it on requires a connected workspace whose Zeke Sync bot is ready
 * and holds {@link grantsSharedChannelBotScopes}.
 */
export const setSlackAllowSharedChannels = (
  member: WorkspaceMember,
  enabled: boolean,
): Effect.Effect<
  { readonly changed: boolean },
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | SlackSharedNotConnected
  | SlackSharedMissingScopes
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const [workspace] = yield* tx
          .select({
            status: slackWorkspaces.status,
            botState: slackWorkspaces.botState,
            botScopes: slackWorkspaces.botScopes,
            allowSharedChannels: slackWorkspaces.allowSharedChannels,
          })
          .from(slackWorkspaces)
          .where(eq(slackWorkspaces.workspaceId, member.workspaceId))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (workspace === undefined || workspace.status !== "connected") {
          return yield* new SlackSharedNotConnected();
        }
        if (
          enabled &&
          (workspace.botState !== "ready" ||
            workspace.botScopes === null ||
            !grantsSharedChannelBotScopes(workspace.botScopes))
        ) {
          return yield* new SlackSharedMissingScopes();
        }
        if (workspace.allowSharedChannels === enabled) {
          return { changed: false };
        }
        yield* tx
          .update(slackWorkspaces)
          .set({ allowSharedChannels: enabled })
          .where(eq(slackWorkspaces.workspaceId, member.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        return { changed: true };
      }),
    );
  }).pipe(Effect.withSpan("setSlackAllowSharedChannels"));

/**
 * Pre-flight checks before calling Slack to create a shared channel:
 * verifies owner/admin role, connected workspace, shared channels enabled,
 * Zeke Sync bot ready with `conversations.connect:write`, Zeke channel name
 * available, and either the admin's own Slack account or the Zeke Sync bot
 * holding channel-create scope for `visibility`.
 */
export const prepareSlackSharedChannel = (
  member: WorkspaceMember,
  input: { readonly name: string; readonly visibility: ChannelVisibility },
): Effect.Effect<
  PreparedSlackSharedChannel,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | SlackSharedNotConnected
  | SlackSharedNotEnabled
  | SlackSharedMissingScopes
  | ChannelNameInUse
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const [workspace] = yield* tx
          .select({
            slackTeamId: slackWorkspaces.slackTeamId,
            status: slackWorkspaces.status,
            botState: slackWorkspaces.botState,
            botUserId: slackWorkspaces.botUserId,
            botScopes: slackWorkspaces.botScopes,
            allowSharedChannels: slackWorkspaces.allowSharedChannels,
          })
          .from(slackWorkspaces)
          .where(eq(slackWorkspaces.workspaceId, member.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        if (workspace === undefined || workspace.status !== "connected") {
          return yield* new SlackSharedNotConnected();
        }
        if (!workspace.allowSharedChannels) {
          return yield* new SlackSharedNotEnabled();
        }
        if (
          workspace.botState !== "ready" ||
          workspace.botUserId === null ||
          workspace.botScopes === null ||
          !grantsSharedChannelInvite(workspace.botScopes)
        ) {
          return yield* new SlackSharedMissingScopes();
        }
        const [taken] = yield* tx
          .select({ id: channels.id })
          .from(channels)
          .where(and(eq(channels.workspaceId, member.workspaceId), eq(channels.name, input.name)))
          .limit(1)
          .pipe(Effect.mapError(toDatabaseError));
        if (taken !== undefined) {
          return yield* new ChannelNameInUse();
        }
        const [account] = yield* tx
          .select({
            slackTeamId: slackAccounts.slackTeamId,
            slackUserId: slackAccounts.slackUserId,
            scopes: slackAccounts.scopes,
          })
          .from(slackAccounts)
          .where(
            and(
              eq(slackAccounts.workspaceId, member.workspaceId),
              eq(slackAccounts.userId, member.userId),
              eq(slackAccounts.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const adminCreator =
          account !== undefined &&
          account.slackTeamId === workspace.slackTeamId &&
          grantsUserChannelCreate(account.scopes, input.visibility)
            ? { slackUserId: account.slackUserId, scopes: account.scopes }
            : null;
        const botCanCreate = grantsBotChannelCreate(workspace.botScopes, input.visibility);
        if (adminCreator === null && !botCanCreate) {
          return yield* new SlackSharedMissingScopes();
        }
        return {
          slackTeamId: workspace.slackTeamId,
          botUserId: workspace.botUserId,
          botScopes: workspace.botScopes,
          botCanCreate,
          adminCreator,
        };
      }),
    );
  }).pipe(Effect.withSpan("prepareSlackSharedChannel"));

/**
 * Atomically records the newly created Slack channel, creates and links the
 * new Zeke channel (with `boundaryTs = emptyChannelBoundary` since the channel
 * is brand new), and inserts the pending `slack_shared_invites` row.
 *
 * If a concurrent `channel_created` auto-sync raced to link the same
 * `slackChannelId` while Slack was sending the invite, locks that existing
 * `channels` row BEFORE `lockSlackOf` (preserving global lock order: step 1 ->
 * step 2 -> step 3 -> ... -> step 12b -> `slack_auto_syncs`), reuses the link,
 * and attaches the pending invite so the already-sent Slack invite is never
 * orphaned.
 */
export const createSlackSharedChannelLink = (
  member: WorkspaceMember,
  input: {
    readonly slackChannelId: string;
    readonly name: string;
    readonly visibility: ChannelVisibility;
    readonly slackInviteId: string;
    readonly recipientEmail: string;
    /** Acting admin's Slack user id when their own account created the channel, else `null`. */
    readonly creatorSlackUserId: string | null;
    readonly botMember: boolean;
    readonly slackCreatedAt: Date | null;
    readonly withBot?: boolean;
  },
): Effect.Effect<
  SlackSharedChannelLinkMade,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | SlackSharedNotConnected
  | ChannelNameInUse
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);

    const attempt = (preLockedChannelId: string | null) =>
      inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          // Step 1: lock actor row and verify role.
          const actor = yield* lockActor(tx, member);
          if (!canManageSlack(actor.role)) {
            return yield* new WorkspaceRoleNotAllowed();
          }

          // Step 2: if a concurrent auto-sync link already exists, lock its
          // `channels` row BEFORE `lockSlackOf` so inserting into
          // `channel_members` never inverts lock order against `undoSlackAutoSync`.
          let lockedChannelId: string | null = null;
          if (preLockedChannelId !== null) {
            const [locked] = yield* tx
              .select({ id: channels.id })
              .from(channels)
              .where(
                and(
                  eq(channels.id, preLockedChannelId),
                  eq(channels.workspaceId, member.workspaceId),
                ),
              )
              .for("update")
              .pipe(Effect.mapError(toDatabaseError));
            lockedChannelId = locked?.id ?? null;
          }

          // Step 3: workspace Slack lock.
          yield* lockSlackOf(tx, member.workspaceId);

          // Step 5: verify connected workspace.
          const [workspace] = yield* tx
            .select({
              slackTeamId: slackWorkspaces.slackTeamId,
              status: slackWorkspaces.status,
            })
            .from(slackWorkspaces)
            .where(eq(slackWorkspaces.workspaceId, member.workspaceId))
            .for("share")
            .pipe(Effect.mapError(toDatabaseError));
          if (workspace === undefined || workspace.status !== "connected") {
            return yield* new SlackSharedNotConnected();
          }

          // Re-check for a raced auto-sync active link under `lockSlackOf`.
          const [existingLink] = yield* tx
            .select({
              id: slackLinks.id,
              channelId: slackLinks.channelId,
            })
            .from(slackLinks)
            .where(
              and(
                eq(slackLinks.workspaceId, member.workspaceId),
                eq(slackLinks.slackChannelId, input.slackChannelId),
                eq(slackLinks.status, "active"),
              ),
            )
            .limit(1)
            .pipe(Effect.mapError(toDatabaseError));

          if (existingLink !== undefined && lockedChannelId !== existingLink.channelId) {
            // A concurrent auto-sync committed between our pre-check and `lockSlackOf`;
            // roll back without writing and retry with `existingLink.channelId` locked at step 2.
            return { kind: "retry" as const, channelId: existingLink.channelId };
          }

          const isPrivate = input.visibility === "private";
          // Step 10: upsert `slack_channels` row marked `isShared: true` and `botMember`.
          yield* tx
            .insert(slackChannels)
            .values({
              workspaceId: member.workspaceId,
              slackTeamId: workspace.slackTeamId,
              slackChannelId: input.slackChannelId,
              kind: "channel",
              name: input.name,
              isPrivate,
              isShared: true,
              isArchived: false,
              isDeleted: false,
              gone: false,
              sharedMarkedAt: sql`now()`,
              botMember: input.botMember,
              botMemberMarkedAt: input.botMember ? sql`now()` : null,
              botRemovedAt: null,
              slackCreatedAt: input.slackCreatedAt,
              creatorSlackUserId: input.creatorSlackUserId,
            })
            .onConflictDoUpdate({
              target: [slackChannels.workspaceId, slackChannels.slackChannelId],
              set: {
                slackTeamId: workspace.slackTeamId,
                name: input.name,
                isPrivate,
                isShared: true,
                isArchived: false,
                isDeleted: false,
                gone: false,
                sharedMarkedAt: sql`now()`,
                botMember: input.botMember,
                botMemberMarkedAt: input.botMember ? sql`now()` : slackChannels.botMemberMarkedAt,
                botRemovedAt: null,
                slackCreatedAt: sql`coalesce(${slackChannels.slackCreatedAt}, ${input.slackCreatedAt})`,
                creatorSlackUserId: sql`coalesce(${slackChannels.creatorSlackUserId}, ${input.creatorSlackUserId})`,
                updatedAt: sql`now()`,
              },
            })
            .pipe(Effect.mapError(toDatabaseError));

          // Step 11: note the acting admin in `slack_channel_members` when their account created it.
          if (input.creatorSlackUserId !== null) {
            yield* tx
              .insert(slackChannelMembers)
              .values({
                workspaceId: member.workspaceId,
                slackChannelId: input.slackChannelId,
                slackUserId: input.creatorSlackUserId,
                seenAt: sql`now()`,
              })
              .onConflictDoUpdate({
                target: [
                  slackChannelMembers.workspaceId,
                  slackChannelMembers.slackChannelId,
                  slackChannelMembers.slackUserId,
                ],
                set: { seenAt: sql`now()` },
              })
              .pipe(Effect.mapError(toDatabaseError));
          }

          // Step 12: reuse raced auto-sync link (whose channel we already locked at step 2),
          // or create a brand-new Zeke channel + active link.
          let channelId: string;
          let linkId: string;
          let addedUserIds: ReadonlyArray<string>;
          if (existingLink !== undefined) {
            channelId = existingLink.channelId;
            linkId = existingLink.id;
            const inserted = yield* tx
              .insert(channelMembers)
              .values({
                channelId,
                workspaceId: member.workspaceId,
                userId: member.userId,
                lastReadSequence: latestSequenceOf(member.workspaceId, channelId),
              })
              .onConflictDoNothing()
              .returning({ userId: channelMembers.userId })
              .pipe(Effect.mapError(toDatabaseError));
            addedUserIds = inserted.map((row) => row.userId);
          } else {
            const names = candidateNames(input.name);
            const taken = yield* tx
              .select({ name: channels.name })
              .from(channels)
              .where(
                and(eq(channels.workspaceId, member.workspaceId), inArray(channels.name, names)),
              )
              .pipe(Effect.mapError(toDatabaseError));
            const takenNames = new Set(taken.map((row) => row.name));
            const chosenName = names.find((candidate) => !takenNames.has(candidate));
            if (chosenName === undefined) {
              return yield* new ChannelNameInUse();
            }
            const [created] = yield* tx
              .insert(channels)
              .values({
                workspaceId: member.workspaceId,
                name: chosenName,
                visibility: input.visibility,
                createdBy: member.userId,
              })
              .returning({ id: channels.id })
              .pipe(
                Effect.mapError(toDatabaseError),
                Effect.catchIf(
                  (error) => isUniqueViolation(error, "channels_workspace_id_name_idx"),
                  () => Effect.fail(new ChannelNameInUse()),
                ),
              );
            if (created === undefined) {
              return yield* Effect.die(new Error("Creating a channel returned no row."));
            }
            channelId = created.id;
            yield* tx
              .insert(channelMembers)
              .values({
                channelId,
                workspaceId: member.workspaceId,
                userId: member.userId,
              })
              .pipe(Effect.mapError(toDatabaseError));
            addedUserIds = [member.userId];
            const [insertedLink] = yield* tx
              .insert(slackLinks)
              .values({
                workspaceId: member.workspaceId,
                channelId,
                slackChannelId: input.slackChannelId,
                status: "active",
                linkedBy: member.userId,
                linkedAt: sql`now()`,
                boundaryTs: emptyChannelBoundary,
                boundaryFailedAt: null,
              })
              .returning({ id: slackLinks.id })
              .pipe(Effect.mapError(toDatabaseError));
            if (insertedLink === undefined) {
              return yield* Effect.die(new Error("Creating a Slack link returned no row."));
            }
            linkId = insertedLink.id;
          }

          // Step 12b: insert the pending external Slack Connect invite.
          yield* tx
            .insert(slackSharedInvites)
            .values({
              workspaceId: member.workspaceId,
              linkId,
              slackInviteId: input.slackInviteId,
              recipientEmail: input.recipientEmail,
              status: "pending",
              invitedBy: member.userId,
            })
            .onConflictDoNothing()
            .pipe(Effect.mapError(toDatabaseError));

          // Step last (`slack_auto_syncs`): clear any concurrent `synced`, `held`,
          // or `joined` auto-sync row for this Slack channel so neither Undo nor
          // a stale held banner can appear on a shared channel.
          yield* tx
            .update(slackAutoSyncs)
            .set({
              state: "linked",
              heldReason: null,
              heldChannelId: null,
              updatedAt: sql`now()`,
            })
            .where(
              and(
                eq(slackAutoSyncs.workspaceId, member.workspaceId),
                eq(slackAutoSyncs.slackChannelId, input.slackChannelId),
                inArray(slackAutoSyncs.state, ["synced", "held", "joined"]),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));

          const channel = yield* readChannel(tx, member.workspaceId, member.userId, channelId, {
            slackBot: input.withBot === true,
            includeSharedInvite: true,
          });
          return {
            kind: "done" as const,
            result: {
              channel,
              linkId,
              channelId,
              visibility: input.visibility,
              addedUserIds,
            },
          };
        }),
      );

    // Pre-check outside the lock for a raced auto-sync link so we can lock its
    // `channels` row at step 2 before acquiring `lockSlackOf` at step 3.
    const [preExisting] = yield* drizzle
      .select({ channelId: slackLinks.channelId })
      .from(slackLinks)
      .where(
        and(
          eq(slackLinks.workspaceId, member.workspaceId),
          eq(slackLinks.slackChannelId, input.slackChannelId),
          eq(slackLinks.status, "active"),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));

    const first = yield* attempt(preExisting?.channelId ?? null);
    if (first.kind === "done") {
      return first.result;
    }
    const second = yield* attempt(first.channelId);
    if (second.kind === "done") {
      return second.result;
    }
    return yield* Effect.die(
      new Error("A shared channel link target changed twice during creation."),
    );
  }).pipe(Effect.withSpan("createSlackSharedChannelLink"));

/**
 * Resolves a pending Slack Connect invite when Slack delivers
 * `shared_channel_invite_accepted` or `shared_channel_invite_declined`.
 *
 * - When `slackInviteId` is provided, matches ONLY active links with that
 *   exact `(workspaceId, slackInviteId)` — never falling back to `slackChannelId`,
 *   so an unrelated invite sent directly in Slack for the same channel can
 *   never misattribute or mutate Zeke's invite.
 * - Falls back to `slackChannelId` only when `slackInviteId` is omitted.
 * - Never overwrites an already-`accepted` invite with a late `declined`.
 */
export const resolveSlackSharedInvite = (input: {
  readonly teamId: string;
  readonly slackInviteId?: string;
  readonly slackChannelId?: string;
  readonly outcome: "accepted" | "declined";
}): Effect.Effect<
  | { readonly workspaceId: string; readonly changed: boolean; readonly linksChanged: boolean }
  | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const inviteId = input.slackInviteId?.trim() || undefined;
    const channelId = input.slackChannelId?.trim() || undefined;
    if (
      input.teamId.includes("\u0000") ||
      (inviteId === undefined && channelId === undefined) ||
      inviteId?.includes("\u0000") === true ||
      channelId?.includes("\u0000") === true
    ) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [workspace] = yield* tx
          .select({ workspaceId: slackWorkspaces.workspaceId })
          .from(slackWorkspaces)
          .where(
            and(
              eq(slackWorkspaces.slackTeamId, input.teamId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (workspace === undefined) {
          return undefined;
        }
        const { workspaceId } = workspace;
        yield* lockSlackOf(tx, workspaceId);
        // Re-verify under the workspace's Slack lock that this team is still connected.
        const [stillConnected] = yield* tx
          .select({ workspaceId: slackWorkspaces.workspaceId })
          .from(slackWorkspaces)
          .where(
            and(
              eq(slackWorkspaces.workspaceId, workspaceId),
              eq(slackWorkspaces.slackTeamId, input.teamId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (stillConnected === undefined) {
          return undefined;
        }

        // Resolve target invite row(s) on active links only, then write in strict
        // lock order: step 10 (`slack_channels`), then step 12b (`slack_shared_invites`).
        const matched =
          inviteId !== undefined
            ? yield* tx
                .select({
                  id: slackSharedInvites.id,
                  status: slackSharedInvites.status,
                  slackChannelId: slackLinks.slackChannelId,
                })
                .from(slackSharedInvites)
                .innerJoin(slackLinks, eq(slackLinks.id, slackSharedInvites.linkId))
                .where(
                  and(
                    eq(slackSharedInvites.workspaceId, workspaceId),
                    eq(slackSharedInvites.slackInviteId, inviteId),
                    eq(slackLinks.workspaceId, workspaceId),
                    eq(slackLinks.status, "active"),
                  ),
                )
                .pipe(Effect.mapError(toDatabaseError))
            : channelId === undefined
              ? []
              : yield* tx
                  .select({
                    id: slackSharedInvites.id,
                    status: slackSharedInvites.status,
                    slackChannelId: slackLinks.slackChannelId,
                  })
                  .from(slackSharedInvites)
                  .innerJoin(slackLinks, eq(slackLinks.id, slackSharedInvites.linkId))
                  .where(
                    and(
                      eq(slackSharedInvites.workspaceId, workspaceId),
                      eq(slackLinks.workspaceId, workspaceId),
                      eq(slackLinks.slackChannelId, channelId),
                      eq(slackLinks.status, "active"),
                    ),
                  )
                  .pipe(Effect.mapError(toDatabaseError));

        const eligibleIds = matched
          .filter((row) =>
            input.outcome === "accepted"
              ? row.status === "pending" || row.status === "declined"
              : row.status === "pending",
          )
          .map((row) => row.id);

        if (input.outcome === "accepted" && matched.length > 0) {
          const slackChannelIdToMark = matched[0]?.slackChannelId ?? channelId;
          if (slackChannelIdToMark !== undefined) {
            yield* tx
              .update(slackChannels)
              .set({ isShared: true, sharedMarkedAt: sql`now()`, updatedAt: sql`now()` })
              .where(
                and(
                  eq(slackChannels.workspaceId, workspaceId),
                  eq(slackChannels.slackChannelId, slackChannelIdToMark),
                ),
              )
              .pipe(Effect.mapError(toDatabaseError));
          }
        }

        if (eligibleIds.length > 0) {
          yield* tx
            .update(slackSharedInvites)
            .set({
              status: input.outcome,
              resolvedAt: sql`coalesce(${slackSharedInvites.resolvedAt}, now())`,
              updatedAt: sql`now()`,
            })
            .where(inArray(slackSharedInvites.id, eligibleIds))
            .pipe(Effect.mapError(toDatabaseError));
        }

        const changed = eligibleIds.length > 0;
        return { workspaceId, changed, linksChanged: changed };
      }),
    );
  }).pipe(Effect.withSpan("resolveSlackSharedInvite"));
