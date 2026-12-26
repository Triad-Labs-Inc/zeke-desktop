-- Gives every doc and doc folder of today its first place (`position`), so
-- nothing moves when apps start to show the stored order: in each place docs
-- come most recently changed first, and a person's own folders follow, by
-- name. The keys are ones `orderKeyBetween` (`docOrder.ts` in `@zeke/shared`)
-- takes: a letter for how many digits follow, then the place's number in base
-- 62. Folders have the next letter, so they come after every doc.
--
-- Never touches `updated_at` or `edited_at`, by which older apps sort. Safe
-- to run twice: only rows with no key get one.
--
-- The lock on `docs` makes its writers wait until the end, while reads go on.
-- Without it, this and a live write of many docs (a folder's or a Space's
-- deletion) could each hold a doc the other waits for. The folders go first:
-- a live write that holds docs only ever takes a key share of a folder, or
-- one it has locked before them. (Deleting a whole workspace or account at
-- that moment may still have Postgres abort one side; both can run again.)
with "digits" as (
	select '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'::text as "all"
), "placed" as (
	select "id", row_number() over (
		partition by "workspace_id", "owner_id" order by lower("name"), "name", "id"
	) - 1 as "n"
	from "doc_folders"
)
update "doc_folders" set "position" = 'e0'
	|| substr("all", ("n" / 238328 % 62)::int + 1, 1)
	|| substr("all", ("n" / 3844 % 62)::int + 1, 1)
	|| substr("all", ("n" / 62 % 62)::int + 1, 1)
	|| substr("all", ("n" % 62)::int + 1, 1)
from "placed", "digits"
where "placed"."id" = "doc_folders"."id" and "doc_folders"."position" is null;
--> statement-breakpoint
lock table "docs" in exclusive mode;
--> statement-breakpoint
with "digits" as (
	select '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'::text as "all"
), "placed" as (
	select "id", row_number() over (
		partition by "workspace_id", "space_id",
			case when "space_id" is null then "owner_id" end,
			case when "space_id" is null then "folder_id" end
		order by "updated_at" desc, "id"
	) - 1 as "n"
	from "docs"
)
update "docs" set "position" = 'd'
	|| substr("all", ("n" / 238328 % 62)::int + 1, 1)
	|| substr("all", ("n" / 3844 % 62)::int + 1, 1)
	|| substr("all", ("n" / 62 % 62)::int + 1, 1)
	|| substr("all", ("n" % 62)::int + 1, 1)
from "placed", "digits"
where "placed"."id" = "docs"."id" and "docs"."position" is null;
