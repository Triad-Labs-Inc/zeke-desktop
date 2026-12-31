CREATE TABLE "agent_writes_done" (
	"id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"connection_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "agent_writes_done_workspace_id_idx" ON "agent_writes_done" ("workspace_id");--> statement-breakpoint
CREATE INDEX "agent_writes_done_connection_id_idx" ON "agent_writes_done" ("connection_id");--> statement-breakpoint
CREATE INDEX "agent_writes_done_created_at_idx" ON "agent_writes_done" ("created_at");--> statement-breakpoint
ALTER TABLE "agent_writes_done" ADD CONSTRAINT "agent_writes_done_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_writes_done" ADD CONSTRAINT "agent_writes_done_connection_id_agent_connections_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE;