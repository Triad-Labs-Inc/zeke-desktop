CREATE TABLE "message_mentions" (
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"message_id" uuid,
	"sequence" bigint NOT NULL,
	"user_id" text,
	CONSTRAINT "message_mentions_pkey" PRIMARY KEY("message_id","user_id"),
	CONSTRAINT "message_mentions_sequence_check" CHECK ("sequence" >= 1)
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "mentions" jsonb;--> statement-breakpoint
CREATE INDEX "message_mentions_count_idx" ON "message_mentions" ("user_id","channel_id","sequence");--> statement-breakpoint
ALTER TABLE "message_mentions" ADD CONSTRAINT "message_mentions_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "message_mentions" ADD CONSTRAINT "message_mentions_message_fkey" FOREIGN KEY ("message_id","channel_id") REFERENCES "messages"("id","channel_id") ON DELETE CASCADE;