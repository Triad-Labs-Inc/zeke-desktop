-- Starts everyone's read position at their channel's latest sequence, so
-- the messages sent before read positions existed do not all show as
-- unread after the deploy. Rows written later start where the code in
-- `src/channels.ts`, `src/workspaces.ts` and `src/conversations.ts` says.
--
-- It is safe to run twice, and next to a Worker that already marks
-- channels read: a position only ever moves forward, so a row already at
-- or past its channel's latest sequence is left alone. A Worker from
-- before this migration (a rollback) never reads or writes the column;
-- rows it inserts start at the default, 0.
--
-- Each latest sequence is read from the end of the (channel_id, sequence)
-- unique index.
UPDATE "channel_members" AS "member"
SET "last_read_sequence" = "latest"."sequence"
FROM (
	SELECT "channel_members"."channel_id", (
		SELECT max("messages"."sequence") FROM "messages"
		WHERE "messages"."channel_id" = "channel_members"."channel_id"
	) AS "sequence"
	FROM "channel_members"
	GROUP BY "channel_members"."channel_id"
) AS "latest"
WHERE "member"."channel_id" = "latest"."channel_id"
	AND "latest"."sequence" IS NOT NULL
	AND "member"."last_read_sequence" < "latest"."sequence";
