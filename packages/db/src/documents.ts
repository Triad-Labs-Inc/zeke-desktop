import type { DocumentRequest, DocumentAnswer } from "@zeke/shared";
import { and, desc, eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, inTransaction, toDatabaseError } from "./Database.ts";
import { type ChannelAccess, lockChannel } from "./channels.ts";
import { documentVersions as versions, users } from "./schema.ts";
import { WorkspaceRoleNotAllowed } from "./workspaces.ts";

const summary = {
  documentId: versions.documentId,
  version: versions.version,
  title: versions.title,
  createdAt: versions.createdAt,
  author: users.name,
};

export const channelDocuments = (access: ChannelAccess, request: DocumentRequest) =>
  Effect.gen(function* () {
    const db = drizzleOf(yield* Database);
    const { workspaceId, channelId, userId } = access;
    const scope = and(eq(versions.workspaceId, workspaceId), eq(versions.channelId, channelId));
    return yield* inTransaction(db, (tx) =>
      Effect.gen(function* () {
        // Serialize appends with membership changes and compare the base under the same lock.
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (channel.kind !== "channel" || !actor.isInChannel)
          return yield* new WorkspaceRoleNotAllowed();
        if (request.kind === "List") {
          const rows = yield* tx
            .selectDistinctOn([versions.documentId], summary)
            .from(versions)
            .leftJoin(users, eq(users.id, versions.authorId))
            .where(scope)
            .orderBy(versions.documentId, desc(versions.version))
            .pipe(Effect.mapError(toDatabaseError));
          return {
            kind: "Documents",
            items: rows
              .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
              .map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
          } as const;
        }
        const { documentId } = request;
        const doc = and(scope, eq(versions.documentId, documentId));
        const [head] = yield* tx
          .select({ version: versions.version })
          .from(versions)
          .where(doc)
          .orderBy(desc(versions.version))
          .limit(1)
          .pipe(Effect.mapError(toDatabaseError));
        let latest = head?.version ?? null;
        const stale = request.kind === "Save" && request.base !== latest;
        if (request.kind === "Save" && !stale) {
          latest = (latest ?? 0) + 1;
          yield* tx
            .insert(versions)
            .values({
              workspaceId,
              channelId,
              documentId,
              version: latest,
              title: request.title,
              body: request.body,
              authorId: userId,
            })
            .pipe(Effect.mapError(toDatabaseError));
        }
        if (latest === null) return { kind: "Missing" } as const;
        const selected = request.kind === "Read" ? (request.version ?? latest) : latest;
        const [row] = yield* tx
          .select({ ...summary, body: versions.body, authorId: versions.authorId })
          .from(versions)
          .leftJoin(users, eq(users.id, versions.authorId))
          .where(and(doc, eq(versions.version, selected)))
          .pipe(Effect.mapError(toDatabaseError));
        if (!row) return { kind: "Missing" } as const;
        const { authorId, ...document } = row;
        // An identical retry after a lost response already produced this revision.
        if (
          request.kind === "Save" &&
          stale &&
          (latest !== (request.base ?? 0) + 1 ||
            authorId !== userId ||
            row.title !== request.title ||
            row.body !== request.body)
        )
          return { kind: "Conflict" } as const;
        return {
          kind: "Document",
          ...document,
          latest,
          createdAt: row.createdAt.toISOString(),
        } as const satisfies DocumentAnswer;
      }),
    );
  });
