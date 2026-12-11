CREATE TABLE "doc_public_links" (
	"doc_id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"token" text NOT NULL,
	"enabled_by_user_id" text NOT NULL,
	"enabled_at" timestamp with time zone DEFAULT now() NOT NULL,
	"owner_read_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "doc_public_links_token_uidx" ON "doc_public_links" ("token");--> statement-breakpoint
CREATE INDEX "doc_public_links_enabled_by_user_id_idx" ON "doc_public_links" ("enabled_by_user_id");--> statement-breakpoint
ALTER TABLE "doc_public_links" ADD CONSTRAINT "doc_public_links_enabled_by_user_id_users_id_fkey" FOREIGN KEY ("enabled_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_public_links" ADD CONSTRAINT "doc_public_links_doc_fkey" FOREIGN KEY ("doc_id","workspace_id") REFERENCES "docs"("id","workspace_id") ON DELETE CASCADE;