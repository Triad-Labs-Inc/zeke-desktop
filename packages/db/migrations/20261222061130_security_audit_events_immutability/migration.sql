-- Enforces append-only immutability on `security_audit_events` (SOC 2 CC7.1 / CC7.2).
-- Any UPDATE, DELETE, or TRUNCATE attempt fails at the database layer, even for
-- roles holding `pg_write_all_data`.
--
-- Safe to run twice: the function is replaced and the triggers are dropped and
-- recreated idempotently.
create or replace function security_audit_events_immutable() returns trigger
language plpgsql as $$
begin
  raise exception 'security_audit_events is append-only: % is not allowed', tg_op
    using errcode = '55000';
end;
$$;
--> statement-breakpoint
drop trigger if exists security_audit_events_no_update_or_delete on security_audit_events;
--> statement-breakpoint
drop trigger if exists security_audit_events_no_truncate on security_audit_events;
--> statement-breakpoint
create trigger security_audit_events_no_update_or_delete
  before update or delete on security_audit_events
  for each row execute function security_audit_events_immutable();
--> statement-breakpoint
create trigger security_audit_events_no_truncate
  before truncate on security_audit_events
  for each statement execute function security_audit_events_immutable();
