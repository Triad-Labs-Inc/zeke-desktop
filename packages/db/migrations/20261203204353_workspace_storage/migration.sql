CREATE TABLE "workspace_storage" (
	"workspace_id" uuid PRIMARY KEY,
	"used_bytes" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "workspace_storage_used_bytes_check" CHECK ("used_bytes" >= 0)
);
--> statement-breakpoint
ALTER TABLE "workspace_storage" ADD CONSTRAINT "workspace_storage_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_files" DROP CONSTRAINT "slack_files_reason_check", ADD CONSTRAINT "slack_files_reason_check" CHECK (("state" = 'in-slack') = ("reason" is not null)
        and ("reason" is null or "reason" in ('too-large', 'blocked', 'not-hosted', 'unreadable', 'unlinked', 'pool-full')));