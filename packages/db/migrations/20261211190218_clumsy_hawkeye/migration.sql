CREATE TABLE "doc_comment_replies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"doc_id" uuid NOT NULL,
	"comment_id" uuid NOT NULL,
	"author_id" text NOT NULL,
	"body" text NOT NULL,
	"mentioned_user_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_comment_replies_body_check" CHECK ("body" = btrim("body") and char_length("body") between 1 and 4000),
	CONSTRAINT "doc_comment_replies_mentioned_user_ids_check" CHECK (cardinality("mentioned_user_ids") <= 50)
);
--> statement-breakpoint
CREATE TABLE "doc_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"doc_id" uuid NOT NULL,
	"author_id" text NOT NULL,
	"quote" text DEFAULT '' NOT NULL,
	"body" text NOT NULL,
	"mentioned_user_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_comments_id_doc_id_workspace_id_key" UNIQUE("id","doc_id","workspace_id"),
	CONSTRAINT "doc_comments_body_check" CHECK ("body" = btrim("body") and char_length("body") between 1 and 4000),
	CONSTRAINT "doc_comments_quote_check" CHECK ("quote" = btrim("quote") and char_length("quote") <= 500),
	CONSTRAINT "doc_comments_mentioned_user_ids_check" CHECK (cardinality("mentioned_user_ids") <= 50),
	CONSTRAINT "doc_comments_resolved_check" CHECK ("resolved_by_user_id" is null or "resolved_at" is not null)
);
--> statement-breakpoint
CREATE INDEX "doc_comment_replies_workspace_id_doc_id_created_at_idx" ON "doc_comment_replies" ("workspace_id","doc_id","created_at");--> statement-breakpoint
CREATE INDEX "doc_comment_replies_comment_id_idx" ON "doc_comment_replies" ("comment_id");--> statement-breakpoint
CREATE INDEX "doc_comment_replies_author_id_idx" ON "doc_comment_replies" ("author_id");--> statement-breakpoint
CREATE INDEX "doc_comments_workspace_id_doc_id_created_at_idx" ON "doc_comments" ("workspace_id","doc_id","created_at");--> statement-breakpoint
CREATE INDEX "doc_comments_author_id_idx" ON "doc_comments" ("author_id");--> statement-breakpoint
CREATE INDEX "doc_comments_resolved_by_user_id_idx" ON "doc_comments" ("resolved_by_user_id") WHERE "resolved_by_user_id" is not null;--> statement-breakpoint
ALTER TABLE "doc_comment_replies" ADD CONSTRAINT "doc_comment_replies_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_comment_replies" ADD CONSTRAINT "doc_comment_replies_author_id_users_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_comment_replies" ADD CONSTRAINT "doc_comment_replies_comment_fkey" FOREIGN KEY ("comment_id","doc_id","workspace_id") REFERENCES "doc_comments"("id","doc_id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_comments" ADD CONSTRAINT "doc_comments_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_comments" ADD CONSTRAINT "doc_comments_author_id_users_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_comments" ADD CONSTRAINT "doc_comments_resolved_by_user_id_users_id_fkey" FOREIGN KEY ("resolved_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "doc_comments" ADD CONSTRAINT "doc_comments_doc_fkey" FOREIGN KEY ("doc_id","workspace_id") REFERENCES "docs"("id","workspace_id") ON DELETE CASCADE;