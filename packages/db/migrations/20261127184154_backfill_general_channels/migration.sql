-- Custom SQL migration file, put your code below! --
-- Gives every workspace made before channels existed its "general" channel,
-- with every owner, admin and member in it; guests are not added. New
-- workspaces get theirs from `createWorkspace` in `src/workspaces.ts`.
--
-- It changes only workspaces that have no general channel, so running it
-- again changes nothing. The conflict clauses keep it safe next to a
-- workspace being created at the same moment, which writes its own general
-- channel; the test in `test/channels.test.ts` runs this file on a shared
-- database.
WITH "created" AS (
	INSERT INTO "channels" ("workspace_id", "name", "visibility", "is_general", "created_by")
	SELECT "workspaces"."id", 'general', 'public', true, "workspaces"."created_by"
	FROM "workspaces"
	WHERE NOT EXISTS (
		SELECT 1 FROM "channels"
		WHERE "channels"."workspace_id" = "workspaces"."id" AND "channels"."is_general"
	)
	ON CONFLICT ("workspace_id") WHERE "is_general" DO NOTHING
	RETURNING "id", "workspace_id"
)
INSERT INTO "channel_members" ("channel_id", "workspace_id", "user_id")
SELECT "created"."id", "workspace_members"."workspace_id", "workspace_members"."user_id"
FROM "created"
INNER JOIN "workspace_members" ON "workspace_members"."workspace_id" = "created"."workspace_id"
WHERE "workspace_members"."role" <> 'guest'
ON CONFLICT DO NOTHING;
