import { isMemberPictureAddress, slackIconTokenShape } from "@zeke/shared/slackIcons";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Base64Url } from "effect/encoding";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  isForeignKeyViolation,
  toDatabaseError,
} from "../Database.ts";
import { slackIcons, users, workspaceMembers } from "../schema.ts";
import { activeMember, type WorkspaceMember } from "../workspaces.ts";

/**
 * The tokens of Zeke Sync bot posts' pictures (`slack_icons`): the
 * address Slack gets as `icon_url`, `GET /api/slack/icons/<token>`
 * (`slackIcons.ts` in `@zeke/shared`), names a random token, never a
 * person or a workspace.
 *
 * - {@link ensureSlackIcon} answers a member's token for their picture
 *   now, making one the first time and a new one when the picture
 *   changed (the old one retired), or `null` when they have no picture
 *   Zeke may serve (and the post then has no `icon_url`: Slack shows the
 *   app's icon).
 * - {@link findSlackIconPicture} answers the picture address behind a
 *   token, only while the token is not retired, its member is still an
 *   active member, and the picture is still the one it was made for (the
 *   digest of `users.image`): a token never serves another picture.
 *
 * Exception to design decision 1: {@link findSlackIconPicture} acts for
 * nobody, from a public request. The token is the capability (128 random
 * bits), it reads our own rows only, and it answers an address Zeke may
 * serve and nothing else.
 *
 * Lock order: each write here is one statement on its own, never inside
 * another transaction: an insert takes the member row's key share (its
 * foreign key, the member rows being first in every order) and then its
 * own row; a retire takes the icon row alone. A member's removal locks
 * the member row and then deletes its icon rows, in the same order. No
 * new step.
 */

/** The SHA-256 (hex) of the picture's address, as `source_digest` keeps it. */
const pictureDigest = sql<string | null>`encode(sha256(convert_to(${users.image}, 'UTF8')), 'hex')`;

/** A new token: 16 random bytes, base64url (22 characters). */
const newToken = () => Base64Url.encode(crypto.getRandomValues(new Uint8Array(16)));

/** How many times {@link ensureSlackIcon} reads again after another write won a race. */
const ensureRounds = 3;

/**
 * The member's icon token for their picture now, or `null` when they
 * have none Zeke may serve (`users.image` empty, or not an address of
 * Google's picture hosts), or are no longer an active member.
 *
 * - The same picture keeps its token.
 * - A changed picture retires the token and makes a new one, so a cached
 *   old picture never stands for the new one.
 * - No picture retires the token.
 *
 * Two calls at once agree on one token: the unique index on a member's
 * token not retired lets one insert win, and the other reads it.
 */
export const ensureSlackIcon = (
  member: WorkspaceMember,
): Effect.Effect<string | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const ofMember = and(
      eq(slackIcons.workspaceId, member.workspaceId),
      eq(slackIcons.userId, member.userId),
      isNull(slackIcons.retiredAt),
    );
    const isMember = and(
      eq(workspaceMembers.workspaceId, member.workspaceId),
      eq(workspaceMembers.userId, member.userId),
      activeMember,
    );
    for (let round = 0; round < ensureRounds; round += 1) {
      const [now] = yield* drizzle
        .select({
          image: users.image,
          digest: pictureDigest,
          token: slackIcons.token,
          sourceDigest: slackIcons.sourceDigest,
        })
        .from(workspaceMembers)
        .innerJoin(users, eq(users.id, workspaceMembers.userId))
        .leftJoin(
          slackIcons,
          and(
            eq(slackIcons.workspaceId, workspaceMembers.workspaceId),
            eq(slackIcons.userId, workspaceMembers.userId),
            isNull(slackIcons.retiredAt),
          ),
        )
        .where(isMember)
        .pipe(Effect.mapError(toDatabaseError));
      if (now === undefined) {
        return null;
      }
      const digest =
        now.image !== null && now.digest !== null && isMemberPictureAddress(now.image)
          ? now.digest
          : null;
      if (digest === null) {
        if (now.token !== null) {
          yield* drizzle
            .update(slackIcons)
            .set({ retiredAt: sql`now()` })
            .where(ofMember)
            .pipe(Effect.mapError(toDatabaseError));
        }
        return null;
      }
      if (now.token !== null && now.sourceDigest === digest) {
        return now.token;
      }
      if (now.token !== null) {
        yield* drizzle
          .update(slackIcons)
          .set({ retiredAt: sql`now()` })
          .where(and(ofMember, ne(slackIcons.sourceDigest, digest)))
          .pipe(Effect.mapError(toDatabaseError));
      }
      // Only while the member is still active and their picture still has
      // this digest; another call's token, made meanwhile, wins. A removal
      // committed while it waits for the member row breaks the foreign key.
      const [made] = yield* drizzle
        .insert(slackIcons)
        .select(
          drizzle
            .select({
              token: sql<string>`${newToken()}::text`.as("token"),
              workspaceId: workspaceMembers.workspaceId,
              userId: workspaceMembers.userId,
              sourceDigest: sql<string>`${digest}::text`.as("source_digest"),
              createdAt: sql<Date>`now()`.as("created_at"),
              retiredAt: sql<Date | null>`null::timestamptz`.as("retired_at"),
            })
            .from(workspaceMembers)
            .innerJoin(users, eq(users.id, workspaceMembers.userId))
            .where(and(isMember, eq(pictureDigest, digest))),
        )
        .onConflictDoNothing()
        .returning({ token: slackIcons.token })
        .pipe(
          Effect.mapError(toDatabaseError),
          // The member removed after the statement saw them: read again,
          // which finds them gone.
          Effect.catchIf(
            (error) => isForeignKeyViolation(error, "slack_icons_member_fkey"),
            () => Effect.succeed([]),
          ),
        );
      if (made !== undefined) {
        return made.token;
      }
    }
    // Pictures changing faster than this reads them: no icon this time.
    return null;
  }).pipe(Effect.withSpan("ensureSlackIcon"));

/**
 * The picture address behind the icon `token`, or `null`: a token of
 * another shape, unknown or retired; a member removed (or a guest whose
 * access ended); no picture now, one Zeke may not serve, or another
 * picture than the token was made for. One answer for all, so the route
 * answers one same 404. Acts for nobody (see the header).
 */
export const findSlackIconPicture = (
  token: string,
): Effect.Effect<string | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!slackIconTokenShape.test(token)) {
      return null;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ image: users.image })
      .from(slackIcons)
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, slackIcons.workspaceId),
          eq(workspaceMembers.userId, slackIcons.userId),
        ),
      )
      .innerJoin(users, eq(users.id, slackIcons.userId))
      .where(
        and(
          eq(slackIcons.token, token),
          isNull(slackIcons.retiredAt),
          activeMember,
          eq(pictureDigest, slackIcons.sourceDigest),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const image = row?.image ?? null;
    return image !== null && isMemberPictureAddress(image) ? image : null;
  }).pipe(Effect.withSpan("findSlackIconPicture"));
