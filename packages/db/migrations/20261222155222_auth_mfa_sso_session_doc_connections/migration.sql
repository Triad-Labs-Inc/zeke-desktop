CREATE TABLE "session_doc_connections" (
	"session_id" text,
	"doc_id" uuid,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_doc_connections_pkey" PRIMARY KEY("session_id","doc_id")
);
--> statement-breakpoint
CREATE TABLE "two_factors" (
	"id" text PRIMARY KEY,
	"secret" text NOT NULL,
	"backup_codes" text NOT NULL,
	"user_id" text NOT NULL,
	"verified" boolean DEFAULT true,
	"failed_verification_count" integer DEFAULT 0,
	"locked_until" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "two_factor_enabled" boolean DEFAULT false;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "require_mfa" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "require_sso" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "sso_provider_id" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "sso_allowed_domains" jsonb;--> statement-breakpoint
CREATE INDEX "session_doc_connections_session_id_idx" ON "session_doc_connections" ("session_id");--> statement-breakpoint
CREATE INDEX "session_doc_connections_doc_id_idx" ON "session_doc_connections" ("doc_id");--> statement-breakpoint
CREATE INDEX "twoFactors_secret_idx" ON "two_factors" ("secret");--> statement-breakpoint
CREATE INDEX "twoFactors_userId_idx" ON "two_factors" ("user_id");--> statement-breakpoint
ALTER TABLE "session_doc_connections" ADD CONSTRAINT "session_doc_connections_session_id_sessions_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "session_doc_connections" ADD CONSTRAINT "session_doc_connections_doc_id_docs_id_fkey" FOREIGN KEY ("doc_id") REFERENCES "docs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "two_factors" ADD CONSTRAINT "two_factors_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;