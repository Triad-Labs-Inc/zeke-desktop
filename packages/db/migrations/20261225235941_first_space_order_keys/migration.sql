-- Gives every Space its first place in each member's own list, by name, as
-- the lists show them today; the keys are as in the migration before this
-- one. Never touches `updated_at`. Safe to run twice: only rows with no key
-- get one.
--
-- Writers of `space_members` wait until the end, while reads go on: a live
-- write of several members (a Space's deletion, someone leaving) could
-- otherwise hold one this waits for, and wait for one this holds.
lock table "space_members" in exclusive mode;
--> statement-breakpoint
with "digits" as (
	select '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'::text as "all"
), "placed" as (
	select "space_members"."space_id", "space_members"."user_id", row_number() over (
		partition by "space_members"."workspace_id", "space_members"."user_id"
		order by lower("spaces"."name"), "spaces"."name", "spaces"."id"
	) - 1 as "n"
	from "space_members"
	inner join "spaces" on "spaces"."id" = "space_members"."space_id"
)
update "space_members" set "position" = 'd'
	|| substr("all", ("n" / 238328 % 62)::int + 1, 1)
	|| substr("all", ("n" / 3844 % 62)::int + 1, 1)
	|| substr("all", ("n" / 62 % 62)::int + 1, 1)
	|| substr("all", ("n" % 62)::int + 1, 1)
from "placed", "digits"
where "placed"."space_id" = "space_members"."space_id"
	and "placed"."user_id" = "space_members"."user_id"
	and "space_members"."position" is null;
