-- Gives every doc, doc folder and Space membership of today its first place
-- (`position`), so nothing moves when apps start to show the stored order:
-- in each place docs come most recently changed first, then a person's own
-- folders by name; and each person's Spaces go by name. The keys are ones
-- `orderKeyBetween` (`docOrder.ts` in `@zeke/shared`) takes: a `d`, then the
-- place's number as four base 62 digits, with room before and after.
--
-- Plain updates with no table lock: reads go on, and a write of the same row
-- waits for this migration. A row inserted meanwhile keeps no key and shows
-- on top, as a new one does. Never touches `updated_at` or `edited_at`, by
-- which older apps sort. Safe to run twice: only rows with no key get one.
with "digits" as (
	select '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'::text as "all"
), "items" as (
	select "id", 'doc' as "kind", "workspace_id",
		"space_id",
		case when "space_id" is null then "owner_id" end as "owner_id",
		case when "space_id" is null then "folder_id" end as "folder_id",
		"updated_at" as "changed_at", '' as "name"
	from "docs"
	union all
	select "id", 'folder', "workspace_id", null, "owner_id", null, null, "name"
	from "doc_folders"
), "placed" as materialized (
	select "id", "kind", row_number() over (
		partition by "workspace_id", "space_id", "owner_id", "folder_id"
		order by "kind", "changed_at" desc, lower("name"), "name", "id"
	) - 1 as "n"
	from "items"
), "keyed" as materialized (
	select "id", "kind", 'd'
		|| substr("all", ("n" / 238328 % 62)::int + 1, 1)
		|| substr("all", ("n" / 3844 % 62)::int + 1, 1)
		|| substr("all", ("n" / 62 % 62)::int + 1, 1)
		|| substr("all", ("n" % 62)::int + 1, 1) as "key"
	from "placed", "digits"
), "folders_keyed" as (
	update "doc_folders" set "position" = "keyed"."key"
	from "keyed"
	where "keyed"."kind" = 'folder' and "keyed"."id" = "doc_folders"."id"
		and "doc_folders"."position" is null
)
update "docs" set "position" = "keyed"."key"
from "keyed"
where "keyed"."kind" = 'doc' and "keyed"."id" = "docs"."id" and "docs"."position" is null;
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
--> statement-breakpoint
-- A Worker from before Space folders (during a deploy, or after a rollback)
-- changes a doc's Space without knowing of `space_folder_id`: the doc leaves
-- its folder here, or its write would fail on `docs_space_folder_fkey` or
-- `docs_space_folder_check`. A write that sets the column is left alone.
create or replace function docs_leave_space_folder() returns trigger
language plpgsql as $$
begin
	new.space_folder_id := null;
	new.position := null;
	return new;
end;
$$;
--> statement-breakpoint
drop trigger if exists docs_leave_space_folder on docs;
--> statement-breakpoint
create trigger docs_leave_space_folder before update of space_id on docs
	for each row
	when (old.space_id is distinct from new.space_id
		and new.space_folder_id is not null
		and new.space_folder_id = old.space_folder_id)
	execute function docs_leave_space_folder();
