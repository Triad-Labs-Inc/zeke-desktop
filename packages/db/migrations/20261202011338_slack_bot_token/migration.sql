ALTER TABLE "slack_oauth_attempts" ADD COLUMN "bot_token_ciphertext" bytea;--> statement-breakpoint
ALTER TABLE "slack_oauth_attempts" ADD COLUMN "bot_token_iv" bytea;--> statement-breakpoint
ALTER TABLE "slack_oauth_attempts" ADD COLUMN "bot_token_key_version" smallint;--> statement-breakpoint
ALTER TABLE "slack_oauth_attempts" ADD COLUMN "bot_user_id" text;--> statement-breakpoint
ALTER TABLE "slack_oauth_attempts" ADD COLUMN "bot_id" text;--> statement-breakpoint
ALTER TABLE "slack_oauth_attempts" ADD COLUMN "app_id" text;--> statement-breakpoint
ALTER TABLE "slack_oauth_attempts" ADD COLUMN "bot_scopes" text;--> statement-breakpoint
ALTER TABLE "slack_tokens_to_revoke" ADD COLUMN "kind" text DEFAULT 'user' NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "bot_token_ciphertext" bytea;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "bot_token_iv" bytea;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "bot_token_key_version" smallint;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "bot_user_id" text;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "bot_id" text;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "app_id" text;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "bot_scopes" text;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "bot_state" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "bot_approved_by" text;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "bot_approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "bot_revoked_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "slack_workspaces_ready_bot_idx" ON "slack_workspaces" ("slack_team_id","bot_user_id") WHERE "bot_state" = 'ready';--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD CONSTRAINT "slack_workspaces_bot_approved_by_users_id_fkey" FOREIGN KEY ("bot_approved_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_tokens_to_revoke" ADD CONSTRAINT "slack_tokens_to_revoke_kind_check" CHECK ("kind" in ('user', 'bot') and ("kind" = 'bot') = ("user_id" = '') and ("kind" = 'user' or "slack_team_id" is not null));--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD CONSTRAINT "slack_workspaces_bot_state_check" CHECK ("bot_state" in ('none', 'ready', 'revoked'));--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD CONSTRAINT "slack_workspaces_bot_token_check" CHECK (("bot_state" = 'ready') = ("bot_token_ciphertext" is not null) and ("bot_token_ciphertext" is null) = ("bot_token_iv" is null) and ("bot_token_ciphertext" is null) = ("bot_token_key_version" is null) and ("bot_state" <> 'ready' or ("bot_user_id" is not null and "bot_id" is not null and "app_id" is not null and "bot_scopes" is not null and "bot_approved_at" is not null)) and ("bot_state" = 'revoked') = ("bot_revoked_at" is not null));--> statement-breakpoint
ALTER TABLE "slack_oauth_attempts" DROP CONSTRAINT "slack_oauth_attempts_result_check", ADD CONSTRAINT "slack_oauth_attempts_result_check" CHECK (("finish_code_hash" is null) = ("slack_team_id" is null) and ("finish_code_hash" is null) = ("slack_team_name" is null) and ("finish_code_hash" is null) = ("slack_user_id" is null) and ("finish_code_hash" is null) = ("scopes" is null) and ("finish_code_hash" is null) = ("finish_expires_at" is null) and ("finish_code_hash" is null or "state_used_at" is not null) and ("finished_at" is null or "finish_code_hash" is not null) and ("token_ciphertext" is null) = ("token_iv" is null) and ("token_ciphertext" is null) = ("token_key_version" is null) and ("token_ciphertext" is not null) = ("finish_code_hash" is not null and "finished_at" is null) and ("bot_token_ciphertext" is null) = ("bot_token_iv" is null) and ("bot_token_ciphertext" is null) = ("bot_token_key_version" is null) and ("bot_token_ciphertext" is null) = ("bot_user_id" is null) and ("bot_token_ciphertext" is null) = ("bot_id" is null) and ("bot_token_ciphertext" is null) = ("app_id" is null) and ("bot_token_ciphertext" is null) = ("bot_scopes" is null));