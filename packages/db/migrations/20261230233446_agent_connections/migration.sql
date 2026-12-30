CREATE TABLE "agent_connection_conversations" (
	"connection_id" text,
	"channel_id" uuid,
	"workspace_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "agent_connection_conversations_pkey" PRIMARY KEY("connection_id","channel_id")
);
--> statement-breakpoint
CREATE TABLE "agent_connection_workspaces" (
	"connection_id" text,
	"workspace_id" uuid,
	"user_id" text NOT NULL,
	"allowed" boolean NOT NULL,
	CONSTRAINT "agent_connection_workspaces_pkey" PRIMARY KEY("connection_id","workspace_id")
);
--> statement-breakpoint
CREATE TABLE "agent_connections" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" text NOT NULL,
	"client_id" text NOT NULL,
	"can_send" boolean NOT NULL,
	"can_edit" boolean NOT NULL,
	"all_workspaces" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "agent_connections_id_user_id_key" UNIQUE("id","user_id")
);
--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "connected_agents_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_access_tokens" ALTER COLUMN "reference_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_consents" ALTER COLUMN "reference_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_refresh_tokens" ALTER COLUMN "reference_id" SET NOT NULL;--> statement-breakpoint
DROP INDEX "oauth_clients_created_at_idx";--> statement-breakpoint
CREATE INDEX "oauth_clients_created_at_idx" ON "oauth_clients" ("created_at") WHERE "approved_at" is null;--> statement-breakpoint
CREATE INDEX "agent_connection_conversations_channel_id_user_id_idx" ON "agent_connection_conversations" ("channel_id","user_id");--> statement-breakpoint
CREATE INDEX "agent_connection_conversations_workspace_id_idx" ON "agent_connection_conversations" ("workspace_id");--> statement-breakpoint
CREATE INDEX "agent_connection_workspaces_member_idx" ON "agent_connection_workspaces" ("workspace_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_connections_user_id_client_id_key" ON "agent_connections" ("user_id","client_id");--> statement-breakpoint
CREATE INDEX "agent_connections_client_id_idx" ON "agent_connections" ("client_id");--> statement-breakpoint
CREATE INDEX "oauth_access_tokens_reference_id_idx" ON "oauth_access_tokens" ("reference_id");--> statement-breakpoint
CREATE INDEX "oauth_access_tokens_expires_at_idx" ON "oauth_access_tokens" ("expires_at");--> statement-breakpoint
CREATE INDEX "oauth_consents_reference_id_idx" ON "oauth_consents" ("reference_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_tokens_reference_id_idx" ON "oauth_refresh_tokens" ("reference_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_tokens_expires_at_idx" ON "oauth_refresh_tokens" ("expires_at");--> statement-breakpoint
CREATE INDEX "oauth_refresh_tokens_revoked_idx" ON "oauth_refresh_tokens" ("revoked") WHERE "revoked" is not null;--> statement-breakpoint
ALTER TABLE "agent_connection_conversations" ADD CONSTRAINT "agent_connection_conversations_connection_fkey" FOREIGN KEY ("connection_id","user_id") REFERENCES "agent_connections"("id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_connection_conversations" ADD CONSTRAINT "agent_connection_conversations_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_connection_conversations" ADD CONSTRAINT "agent_connection_conversations_channel_member_fkey" FOREIGN KEY ("channel_id","user_id") REFERENCES "channel_members"("channel_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_connection_workspaces" ADD CONSTRAINT "agent_connection_workspaces_connection_fkey" FOREIGN KEY ("connection_id","user_id") REFERENCES "agent_connections"("id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_connection_workspaces" ADD CONSTRAINT "agent_connection_workspaces_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_connections" ADD CONSTRAINT "agent_connections_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_connections" ADD CONSTRAINT "agent_connections_client_id_oauth_clients_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "oauth_clients"("client_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_access_tokens" ADD CONSTRAINT "oauth_access_tokens_connection_fkey" FOREIGN KEY ("reference_id","user_id") REFERENCES "agent_connections"("id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_consents" ADD CONSTRAINT "oauth_consents_connection_fkey" FOREIGN KEY ("reference_id","user_id") REFERENCES "agent_connections"("id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_refresh_tokens" ADD CONSTRAINT "oauth_refresh_tokens_connection_fkey" FOREIGN KEY ("reference_id","user_id") REFERENCES "agent_connections"("id","user_id") ON DELETE CASCADE;