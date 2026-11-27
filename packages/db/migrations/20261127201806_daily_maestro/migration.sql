CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"sequence" bigint NOT NULL,
	"author_user_id" text,
	"client_message_id" uuid NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_channel_id_sequence_key" UNIQUE("channel_id","sequence"),
	CONSTRAINT "messages_sequence_check" CHECK ("sequence" >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "messages_channel_id_author_user_id_client_message_id_idx" ON "messages" ("channel_id","author_user_id","client_message_id");--> statement-breakpoint
CREATE INDEX "messages_author_user_id_idx" ON "messages" ("author_user_id");--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_author_user_id_users_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;