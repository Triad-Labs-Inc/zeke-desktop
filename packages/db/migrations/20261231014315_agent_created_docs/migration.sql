CREATE TABLE "agent_created_docs" (
	"doc_id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"connection_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "agent_created_docs_workspace_id_idx" ON "agent_created_docs" ("workspace_id");--> statement-breakpoint
CREATE INDEX "agent_created_docs_connection_id_idx" ON "agent_created_docs" ("connection_id");--> statement-breakpoint
CREATE INDEX "agent_created_docs_created_at_idx" ON "agent_created_docs" ("created_at");--> statement-breakpoint
ALTER TABLE "agent_created_docs" ADD CONSTRAINT "agent_created_docs_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_created_docs" ADD CONSTRAINT "agent_created_docs_connection_id_agent_connections_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE;