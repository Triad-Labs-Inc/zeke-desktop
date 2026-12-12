CREATE TABLE "doc_comment_inbox_reads" (
	"workspace_id" uuid NOT NULL,
	"doc_id" uuid NOT NULL,
	"comment_id" uuid,
	"user_id" text,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_comment_inbox_reads_pkey" PRIMARY KEY("comment_id","user_id")
);
--> statement-breakpoint
CREATE INDEX "doc_comment_inbox_reads_workspace_member_idx" ON "doc_comment_inbox_reads" ("workspace_id","user_id");--> statement-breakpoint
ALTER TABLE "doc_comment_inbox_reads" ADD CONSTRAINT "doc_comment_inbox_reads_comment_fkey" FOREIGN KEY ("comment_id","doc_id","workspace_id") REFERENCES "doc_comments"("id","doc_id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_comment_inbox_reads" ADD CONSTRAINT "doc_comment_inbox_reads_workspace_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;