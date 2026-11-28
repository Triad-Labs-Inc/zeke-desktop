-- Gives every member of a workspace who has none their notes: the
-- conversation with only themselves. New members get theirs from
-- `createWorkspace` and `acceptInvite` (`restoreConversations` in
-- `src/conversations.ts`).
--
-- The people key is `peopleKey` in `src/conversations.ts`, which is
-- `JSON.stringify` of the sorted user ids: for one id, `array_to_json`
-- writes exactly the same text (compact, with the same escapes).
--
-- It is safe to run twice: the unique index on (workspace_id, people_key)
-- turns a second insert of the same notes into nothing, and only the rows
-- this statement inserted get their people. The conflict clauses also keep
-- it safe next to a member joining at the same moment, who gets their own.
WITH "created" AS (
	INSERT INTO "channels" ("workspace_id", "kind", "visibility", "people_key", "created_by")
	SELECT "workspace_id", 'conversation', 'private', array_to_json(ARRAY["user_id"])::text, "user_id"
	FROM "workspace_members"
	ON CONFLICT ("workspace_id", "people_key") DO NOTHING
	RETURNING "id", "workspace_id", "created_by"
),
"people" AS (
	INSERT INTO "conversation_people" ("channel_id", "workspace_id", "user_id", "hidden_after_sequence")
	SELECT "id", "workspace_id", "created_by", -1
	FROM "created"
	ON CONFLICT DO NOTHING
	RETURNING "channel_id", "workspace_id", "user_id"
)
INSERT INTO "channel_members" ("channel_id", "workspace_id", "user_id")
SELECT "channel_id", "workspace_id", "user_id"
FROM "people"
ON CONFLICT DO NOTHING;
