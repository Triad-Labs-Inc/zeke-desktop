CREATE TABLE "slack_tokens_to_revoke" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"slack_team_id" text,
	"slack_user_id" text NOT NULL,
	"token_ciphertext" bytea NOT NULL,
	"token_iv" bytea NOT NULL,
	"token_key_version" smallint NOT NULL,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_try_at" timestamp with time zone DEFAULT now() NOT NULL,
	"tries" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "slack_tokens_to_revoke_tries_check" CHECK ("tries" >= 0)
);
--> statement-breakpoint
ALTER TABLE "slack_accounts" ADD COLUMN "revoked_reason" text;--> statement-breakpoint
CREATE INDEX "slack_oauth_attempts_held_team_user_idx" ON "slack_oauth_attempts" ("slack_team_id","slack_user_id") WHERE "token_ciphertext" is not null;--> statement-breakpoint
CREATE INDEX "slack_tokens_to_revoke_next_try_idx" ON "slack_tokens_to_revoke" ("next_try_at");--> statement-breakpoint
ALTER TABLE "slack_accounts" ADD CONSTRAINT "slack_accounts_revoked_reason_check" CHECK ("revoked_reason" is null or "revoked_reason" in ('slack', 'unreadable'));