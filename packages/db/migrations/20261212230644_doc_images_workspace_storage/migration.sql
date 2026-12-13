-- Counts doc images in `workspace_storage.used_bytes` (`workspaceStorage.ts`
-- says the rules), as `workspace_storage_trigger` counts message files: a
-- row of `doc_images` counts its `size` toward its workspace from its
-- insert until its status turns `removing` or it is deleted.
--
-- The same per-statement triggers with transition tables, touching the
-- workspaces in the order of their ids, through the same
-- `workspace_storage_add` (which never takes a total below 0). A statement
-- that changes nothing that counts (a deleted doc's foreign key clearing
-- `doc_id` of rows already `removing`) writes nothing here.
--
-- Safe to run twice: the function is replaced, the triggers dropped and
-- made again, and each workspace's total is computed afresh from both
-- tables' rows. The table locks make the backfill exact: writes of either
-- table wait for this migration's commit, after which the triggers count
-- them. `doc_images` is new and empty on the first run.
lock table message_files, doc_images in share row exclusive mode;
--> statement-breakpoint
create or replace function doc_images_count_storage() returns trigger
language plpgsql as $$
declare
  moved record;
begin
  if tg_op = 'INSERT' then
    for moved in
      select workspace_id, sum(size)::bigint as bytes from new_images
      where status <> 'removing'
      group by workspace_id order by workspace_id
    loop
      perform workspace_storage_add(moved.workspace_id, moved.bytes);
    end loop;
  elsif tg_op = 'UPDATE' then
    for moved in
      select workspace_id, sum(bytes)::bigint as bytes from (
        select workspace_id, size::bigint as bytes from new_images where status <> 'removing'
        union all
        select workspace_id, -size::bigint as bytes from old_images where status <> 'removing'
      ) as changed
      group by workspace_id having sum(bytes) <> 0 order by workspace_id
    loop
      perform workspace_storage_add(moved.workspace_id, moved.bytes);
    end loop;
  elsif tg_op = 'DELETE' then
    for moved in
      select workspace_id, -sum(size)::bigint as bytes from old_images
      where status <> 'removing'
      group by workspace_id order by workspace_id
    loop
      perform workspace_storage_add(moved.workspace_id, moved.bytes);
    end loop;
  end if;
  return null;
end;
$$;
--> statement-breakpoint
drop trigger if exists doc_images_storage_insert on doc_images;
--> statement-breakpoint
drop trigger if exists doc_images_storage_update on doc_images;
--> statement-breakpoint
drop trigger if exists doc_images_storage_delete on doc_images;
--> statement-breakpoint
create trigger doc_images_storage_insert after insert on doc_images
  referencing new table as new_images
  for each statement execute function doc_images_count_storage();
--> statement-breakpoint
create trigger doc_images_storage_update after update on doc_images
  referencing old table as old_images new table as new_images
  for each statement execute function doc_images_count_storage();
--> statement-breakpoint
create trigger doc_images_storage_delete after delete on doc_images
  referencing old table as old_images
  for each statement execute function doc_images_count_storage();
--> statement-breakpoint
with counted as (
  select workspace_id, size::bigint as bytes from message_files where status <> 'removing'
  union all
  select workspace_id, size::bigint as bytes from doc_images where status <> 'removing'
)
insert into workspace_storage (workspace_id, used_bytes)
select workspace.id, coalesce(sum(counted.bytes), 0)
from workspaces as workspace
left join counted on counted.workspace_id = workspace.id
group by workspace.id
order by workspace.id
on conflict (workspace_id) do update set used_bytes = excluded.used_bytes;
