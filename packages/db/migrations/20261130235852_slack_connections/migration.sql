CREATE TABLE "slack_accounts" (
	"workspace_id" uuid,
	"user_id" text,
	"slack_team_id" text NOT NULL,
	"slack_user_id" text NOT NULL,
	"token_ciphertext" bytea,
	"token_iv" bytea,
	"token_key_version" smallint,
	"scopes" text NOT NULL,
	"status" text NOT NULL,
	"connected_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "slack_accounts_pkey" PRIMARY KEY("workspace_id","user_id"),
	CONSTRAINT "slack_accounts_status_check" CHECK ("status" in ('connected', 'revoked')),
	CONSTRAINT "slack_accounts_token_check" CHECK (("status" = 'connected') = ("token_ciphertext" is not null) and ("token_ciphertext" is null) = ("token_iv" is null) and ("token_ciphertext" is null) = ("token_key_version" is null) and ("status" = 'revoked') = ("revoked_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "slack_oauth_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"purpose" text NOT NULL,
	"desktop_build" text NOT NULL,
	"state_hash" text NOT NULL UNIQUE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now() + interval '10 minutes' NOT NULL,
	"state_used_at" timestamp with time zone,
	"slack_team_id" text,
	"slack_team_name" text,
	"slack_user_id" text,
	"scopes" text,
	"token_ciphertext" bytea,
	"token_iv" bytea,
	"token_key_version" smallint,
	"finish_code_hash" text UNIQUE,
	"finish_expires_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "slack_oauth_attempts_purpose_check" CHECK ("purpose" in ('workspace', 'own')),
	CONSTRAINT "slack_oauth_attempts_desktop_build_check" CHECK ("desktop_build" in ('installed', 'development')),
	CONSTRAINT "slack_oauth_attempts_result_check" CHECK (("finish_code_hash" is null) = ("slack_team_id" is null) and ("finish_code_hash" is null) = ("slack_team_name" is null) and ("finish_code_hash" is null) = ("slack_user_id" is null) and ("finish_code_hash" is null) = ("scopes" is null) and ("finish_code_hash" is null) = ("finish_expires_at" is null) and ("finish_code_hash" is null or "state_used_at" is not null) and ("finished_at" is null or "finish_code_hash" is not null) and ("token_ciphertext" is null) = ("token_iv" is null) and ("token_ciphertext" is null) = ("token_key_version" is null) and ("token_ciphertext" is not null) = ("finish_code_hash" is not null and "finished_at" is null))
);
--> statement-breakpoint
CREATE TABLE "slack_workspaces" (
	"workspace_id" uuid PRIMARY KEY,
	"slack_team_id" text NOT NULL,
	"slack_team_name" text NOT NULL,
	"status" text NOT NULL,
	"connected_by" text,
	"connected_at" timestamp with time zone NOT NULL,
	"disconnected_at" timestamp with time zone,
	"disconnect_reason" text,
	CONSTRAINT "slack_workspaces_status_check" CHECK ("status" in ('connected', 'disconnected')),
	CONSTRAINT "slack_workspaces_disconnected_check" CHECK (("status" = 'disconnected') = ("disconnected_at" is not null) and ("disconnected_at" is null) = ("disconnect_reason" is null) and ("disconnect_reason" is null or "disconnect_reason" in ('admin', 'slack')))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "slack_accounts_connected_slack_user_idx" ON "slack_accounts" ("workspace_id","slack_user_id") WHERE "status" = 'connected';--> statement-breakpoint
CREATE INDEX "slack_oauth_attempts_member_idx" ON "slack_oauth_attempts" ("workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "slack_oauth_attempts_expires_idx" ON "slack_oauth_attempts" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_workspaces_connected_team_idx" ON "slack_workspaces" ("slack_team_id") WHERE "status" = 'connected';--> statement-breakpoint
ALTER TABLE "slack_accounts" ADD CONSTRAINT "slack_accounts_workspace_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_oauth_attempts" ADD CONSTRAINT "slack_oauth_attempts_workspace_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD CONSTRAINT "slack_workspaces_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD CONSTRAINT "slack_workspaces_connected_by_users_id_fkey" FOREIGN KEY ("connected_by") REFERENCES "users"("id") ON DELETE SET NULL;