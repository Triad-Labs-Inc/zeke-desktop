-- Takes a doc out of its old place when a write moves it and leaves that
-- place's columns as they were. Only a Worker from before the order does
-- (during a deploy, or after a rollback): it knows of neither `position` nor
-- `space_folder_id`, so its move would carry one place's key into another,
-- or fail on `docs_space_folder_fkey` or `docs_space_folder_check`. A write
-- that sets the columns itself is left alone.
--
-- Its own migration, so its lock on `docs` (writes wait, reads go on) is
-- held for this alone and not for the backfills after it. Safe to run twice.
create or replace function docs_leave_place() returns trigger
language plpgsql as $$
begin
	if new.position is not distinct from old.position then
		new.position := null;
	end if;
	if new.space_id is distinct from old.space_id
		and new.space_folder_id is not distinct from old.space_folder_id then
		new.space_folder_id := null;
	end if;
	return new;
end;
$$;
--> statement-breakpoint
create or replace trigger docs_leave_place before update of space_id, folder_id on docs
	for each row
	when (old.space_id is distinct from new.space_id
		or old.folder_id is distinct from new.folder_id)
	execute function docs_leave_place();
