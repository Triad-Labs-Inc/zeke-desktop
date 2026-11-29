-- Fills in what threads counted before this deploy lack: each parent's
-- recent repliers, and a seen position for the people who follow each
-- thread, so no thread shows "New" for anyone after the deploy. Replies
-- counted later keep both up to date (`countReply` in `src/threads.ts`).
--
-- The repliers: up to three different authors of the thread's replies,
-- newest first by their own latest reply, the same list `countReply`
-- would have kept, except that a reply whose account was deleted before
-- this ran has no author left to name, so it is left out.
--
-- The seen positions: the parent's author and every author of a reply
-- get a row at the thread's last reply sequence. A row already there is
-- left alone: it was written by a Worker that already keeps them, so it
-- says what that person has really seen.
--
-- Both statements are safe to run twice, and next to a Worker that already
-- writes the column and the table. A Worker from before this migration
-- never reads or writes either, both after a rollback and during the
-- deploy itself (Alchemy applies the migrations before it uploads the new
-- Worker, so the older one keeps serving for that window). A reply it
-- saves then leaves the thread's repliers as they were and moves nobody's
-- seen position, so until that thread's next reply under a newer Worker its
-- avatars can miss the newest replier and its "New" can be wrong: shown to
-- the reply's own author, or missing for someone who follows the thread
-- only through that reply.
UPDATE "messages" AS "parent"
SET "recent_replier_ids" = "repliers"."ids"
FROM (
	SELECT "latest"."parent_message_id",
		(array_agg("latest"."author_user_id" ORDER BY "latest"."sequence" DESC))[1:3] AS "ids"
	FROM (
		SELECT "reply"."parent_message_id", "reply"."author_user_id", max("reply"."sequence") AS "sequence"
		FROM "messages" AS "reply"
		WHERE "reply"."parent_message_id" IS NOT NULL
			AND "reply"."author_user_id" IS NOT NULL
		GROUP BY "reply"."parent_message_id", "reply"."author_user_id"
	) AS "latest"
	GROUP BY "latest"."parent_message_id"
) AS "repliers"
WHERE "parent"."id" = "repliers"."parent_message_id"
	AND "parent"."recent_replier_ids" IS DISTINCT FROM "repliers"."ids";
--> statement-breakpoint
INSERT INTO "thread_reads" ("workspace_id", "channel_id", "parent_message_id", "user_id", "last_seen_sequence")
SELECT "parent"."workspace_id", "parent"."channel_id", "parent"."id", "follower"."user_id",
	"parent"."last_reply_sequence"
FROM "messages" AS "parent"
CROSS JOIN LATERAL (
	SELECT "parent"."author_user_id" AS "user_id"
	UNION
	SELECT "reply"."author_user_id" FROM "messages" AS "reply"
	WHERE "reply"."parent_message_id" = "parent"."id"
		AND "reply"."channel_id" = "parent"."channel_id"
) AS "follower"
WHERE "parent"."reply_count" > 0
	AND "follower"."user_id" IS NOT NULL
ON CONFLICT ("parent_message_id", "user_id") DO NOTHING;
