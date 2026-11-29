CREATE TABLE "thread_reads" (
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"parent_message_id" uuid,
	"user_id" text,
	"last_seen_sequence" bigint NOT NULL,
	CONSTRAINT "thread_reads_pkey" PRIMARY KEY("parent_message_id","user_id"),
	CONSTRAINT "thread_reads_last_seen_sequence_check" CHECK ("last_seen_sequence" >= 0)
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "recent_replier_ids" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
CREATE INDEX "thread_reads_user_id_idx" ON "thread_reads" ("user_id");--> statement-breakpoint
ALTER TABLE "thread_reads" ADD CONSTRAINT "thread_reads_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "thread_reads" ADD CONSTRAINT "thread_reads_parent_fkey" FOREIGN KEY ("parent_message_id","channel_id") REFERENCES "messages"("id","channel_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_recent_repliers_check" CHECK (cardinality("recent_replier_ids") <= 3);