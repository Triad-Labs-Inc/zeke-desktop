-- Keeps `workspace_storage.used_bytes` (`workspaceStorage.ts` says the
-- rules): a row of `message_files` counts its `size` toward its workspace
-- from its insert until its status turns `removing` or it is deleted. The
-- counting is a trigger, so every writer is counted, a Worker from before
-- the pool included (during a deploy, or after a rollback).
--
-- The triggers are per statement, with transition tables: each statement
-- that changes what counts adds or takes away one sum per workspace, and
-- touches the workspaces in the order of their ids, so two statements that
-- each change several workspaces (the sweep, a person's removal of their
-- unsent uploads) lock their storage rows in one order and never deadlock.
-- They lock nothing before every row of the statement is written. A
-- statement that changes nothing that counts (a piece recorded, a file
-- attached to its message) writes nothing here.
--
-- Plain functions (SECURITY INVOKER): the server's role writes
-- `workspace_storage` as it writes every table.
--
-- Safe to run twice: the functions are replaced, the triggers dropped and
-- made again, and each workspace's total is computed afresh from its rows.
-- The table lock makes the backfill exact: writes of `message_files` wait
-- for this migration's commit, after which the triggers count them.
lock table message_files in share row exclusive mode;
--> statement-breakpoint
create or replace function workspace_storage_add(target uuid, bytes bigint) returns void
language plpgsql as $$
begin
  if bytes > 0 then
    insert into workspace_storage (workspace_id, used_bytes) values (target, bytes)
    on conflict (workspace_id)
      do update set used_bytes = workspace_storage.used_bytes + excluded.used_bytes;
  elsif bytes < 0 then
    -- Never below 0, so a removal is never refused, whatever the total says.
    update workspace_storage set used_bytes = greatest(used_bytes + bytes, 0)
    where workspace_id = target;
  end if;
end;
$$;
--> statement-breakpoint
create or replace function message_files_count_storage() returns trigger
language plpgsql as $$
declare
  moved record;
begin
  if tg_op = 'INSERT' then
    for moved in
      select workspace_id, sum(size)::bigint as bytes from new_files
      where status <> 'removing'
      group by workspace_id order by workspace_id
    loop
      perform workspace_storage_add(moved.workspace_id, moved.bytes);
    end loop;
  elsif tg_op = 'UPDATE' then
    for moved in
      select workspace_id, sum(bytes)::bigint as bytes from (
        select workspace_id, size as bytes from new_files where status <> 'removing'
        union all
        select workspace_id, -size as bytes from old_files where status <> 'removing'
      ) as changed
      group by workspace_id having sum(bytes) <> 0 order by workspace_id
    loop
      perform workspace_storage_add(moved.workspace_id, moved.bytes);
    end loop;
  elsif tg_op = 'DELETE' then
    for moved in
      select workspace_id, -sum(size)::bigint as bytes from old_files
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
drop trigger if exists message_files_storage_insert on message_files;
--> statement-breakpoint
drop trigger if exists message_files_storage_update on message_files;
--> statement-breakpoint
drop trigger if exists message_files_storage_delete on message_files;
--> statement-breakpoint
create trigger message_files_storage_insert after insert on message_files
  referencing new table as new_files
  for each statement execute function message_files_count_storage();
--> statement-breakpoint
create trigger message_files_storage_update after update on message_files
  referencing old table as old_files new table as new_files
  for each statement execute function message_files_count_storage();
--> statement-breakpoint
create trigger message_files_storage_delete after delete on message_files
  referencing old table as old_files
  for each statement execute function message_files_count_storage();
--> statement-breakpoint
insert into workspace_storage (workspace_id, used_bytes)
select workspace.id, coalesce(sum(file.size) filter (where file.status <> 'removing'), 0)
from workspaces as workspace
left join message_files as file on file.workspace_id = workspace.id
group by workspace.id
order by workspace.id
on conflict (workspace_id) do update set used_bytes = excluded.used_bytes;
