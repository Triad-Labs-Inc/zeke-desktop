import { storagePoolLimit } from "@zeke/shared/storagePool";
import { canSeeStorage } from "@zeke/shared/workspacePermissions";
import { sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { workspaceMembers, workspaces, workspaceStorage } from "./schema.ts";
import { activeMember, type WorkspaceMember, WorkspaceRoleNotAllowed } from "./workspaces.ts";

/**
 * A workspace's file storage: how many bytes of the file store its
 * message files hold, against its fair-use pool (`storagePool.ts` in
 * `@zeke/shared`: 50 GB for each owner, admin and member, at least 50 GB).
 *
 * **Counting.** `workspace_storage.used_bytes` is a running total that no
 * code here writes: the triggers of the migration
 * `workspace_storage_trigger` keep it. A `message_files` row counts its
 * `size` from its insert (an upload's start, a Slack file's copy) until its
 * status turns `removing` (the uploader removed it, its message was
 * deleted, the sweep took an unsent upload, a Slack copy failed) or the row
 * is deleted, whichever comes first. So an upload not sent yet counts at
 * the size it declared from the moment it starts, and uploads started at
 * once can never pass the pool together; files in direct messages and
 * notes count like any; a Slack copy counts. A doc image (`doc_images`)
 * counts the same way, through the triggers of the migration
 * `doc_images_workspace_storage`, from its insert until it turns `removing`
 * (its doc or workspace was deleted, storing its bytes failed, or the
 * sweep found it left `storing`) or is deleted: a `storing` row counts. Custom emoji, in the same
 * store, do not: they are bounded on their own (`maxCustomEmoji` images of
 * at most `customEmojiMaxBytes`, 512 MB a workspace at most). Being a
 * trigger, it counts every writer, a Worker from before the pool too.
 *
 * **Checking.** A writer that adds a file the pool must take first locks
 * the workspace's storage row ({@link lockStorageOf}, which makes the row
 * when the workspace has none), reads the total and the pool, and inserts
 * the file's row only when the total plus its size fits, in the same
 * transaction: the insert's trigger then adds to the row it holds. Two
 * starts at once take turns on the row, so the second reads the first's
 * size. {@link StoragePoolFull} otherwise. The pool's members are counted
 * at that moment (owners, admins and members, `activeMember`), through the
 * primary key of `workspace_members`; a pool that shrinks below the total
 * (members left) removes nothing, it only refuses new files.
 *
 * **Lock order.** The storage row is the last lock of any transaction that
 * takes it, but for what that transaction locks afterwards under a channel
 * lock it already holds:
 *
 * - An upload's start takes the person's upload-limit lock, then the
 *   storage row, then inserts its file (`messageFileUploads.ts`). A Slack
 *   copy's start takes the storage row, then inserts (`slackFiles.ts`).
 *   A doc image's insert, or a version copy's, takes the member row and
 *   the doc's row (`lockDoc`), then the storage row, then inserts
 *   (`docImages.ts`). None locks anything after.
 * - Every other writer meets the row through the trigger, at the end of a
 *   statement that turned files `removing`, after that statement locked
 *   its file rows: a message's delete (after the member row and the
 *   channel row), a Slack event's write and a Slack copy's finish (after
 *   the channel row), an auto-sync Undo (after the Slack lock and the
 *   channel row), the uploader's removal, the sweep. Some of them lock
 *   more after it (the message's row, the channel's `channel_members`,
 *   its `slack_files` rows), always of the one channel whose lock they
 *   hold: any other transaction that waits for the storage row while
 *   holding locks holds the person's upload-limit lock (a start, which
 *   holds nothing of a channel), or that channel's lock (which the first
 *   holds, so it cannot), or another channel's (whose rows the first never
 *   asks for). So no wait goes round in a circle. A statement that touches
 *   several workspaces (the sweep, a person's removal of their unsent
 *   uploads) locks their rows in the order of their ids.
 *
 * Exception to design decision 1, as the files sweep is: the trigger acts
 * for nobody, on the workspace ids of the rows written. The usage is read
 * only with the owner's or admin's `WorkspaceMember` ({@link readWorkspaceStorage}).
 */

/**
 * The workspace's file storage cannot take a file of that size: its
 * total, uploads not sent yet included, plus the size would pass its
 * pool. `workspaceName` is for the refusal's words only.
 */
export class StoragePoolFull extends Schema.TaggedError<
  StoragePoolFull,
  { readonly brand: unique symbol }
>()("StoragePoolFull", { workspaceName: Schema.String }) {}

/** A workspace's storage as owners and admins read it. */
export interface WorkspaceStorageUse {
  readonly usedBytes: number;
  readonly limitBytes: number;
  /** Its owners, admins and members, counted now. */
  readonly members: number;
}

/** The workspace's owners, admins and members: guests never count, nor anyone inactive. */
const poolMembersOf = (workspaceId: string) =>
  sql`(select count(*) from ${workspaceMembers}
    where ${workspaceMembers.workspaceId} = ${workspaceId}::uuid
      and ${workspaceMembers.role} <> 'guest' and ${activeMember})`;

/**
 * Locks workspace `workspaceId`'s storage row until the end of `tx`,
 * making it when there is none, and answers its total, its members and
 * its name: one statement. `workspaceId` is read from our rows (a
 * `ChannelAccess`, a leased Slack file).
 */
const lockStorageOf = (tx: Transaction, workspaceId: string) =>
  tx
    .execute<{
      readonly used_bytes: string | number;
      readonly members: string | number;
      readonly name: string | null;
    }>(
      sql`with locked as (
          insert into ${workspaceStorage} as storage (workspace_id) values (${workspaceId}::uuid)
          on conflict (workspace_id) do update set used_bytes = storage.used_bytes
          returning storage.used_bytes
        )
        select locked.used_bytes, ${poolMembersOf(workspaceId)} as members,
          (select ${workspaces.name} from ${workspaces}
            where ${workspaces.id} = ${workspaceId}::uuid) as name
        from locked`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => ({
        usedBytes: Number(row?.used_bytes ?? 0),
        members: Number(row?.members ?? 0),
        name: row?.name ?? "",
      })),
    );

/**
 * Inside `tx`, before inserting a file of `size` bytes for workspace
 * `workspaceId`: locks its storage row ({@link lockStorageOf}) and fails
 * with {@link StoragePoolFull} when the pool cannot take it. The caller
 * inserts the file's row in the same transaction, after this.
 */
export const checkStorageTakes = (
  tx: Transaction,
  workspaceId: string,
  size: number,
): Effect.Effect<void, StoragePoolFull | DatabaseError> =>
  Effect.gen(function* () {
    const storage = yield* lockStorageOf(tx, workspaceId);
    if (storage.usedBytes + size > storagePoolLimit(storage.members)) {
      return yield* new StoragePoolFull({ workspaceName: storage.name });
    }
    return undefined;
  });

/**
 * The workspace's storage, for its owners and admins (`canSeeStorage`),
 * else {@link WorkspaceRoleNotAllowed}: one statement, locking nothing. A
 * workspace with no row yet holds nothing.
 */
export const readWorkspaceStorage = (
  member: WorkspaceMember,
): Effect.Effect<WorkspaceStorageUse, WorkspaceRoleNotAllowed | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!canSeeStorage(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly used_bytes: string | number; readonly members: string | number }>(
        sql`select coalesce((select ${workspaceStorage.usedBytes} from ${workspaceStorage}
            where ${workspaceStorage.workspaceId} = ${member.workspaceId}::uuid), 0) as used_bytes,
          ${poolMembersOf(member.workspaceId)} as members`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    const members = Number(row?.members ?? 0);
    return {
      usedBytes: Number(row?.used_bytes ?? 0),
      limitBytes: storagePoolLimit(members),
      members,
    };
  }).pipe(Effect.withSpan("readWorkspaceStorage"));
