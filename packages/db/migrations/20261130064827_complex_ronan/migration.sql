CREATE TABLE "message_reactions" (
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"message_id" uuid,
	"emoji" text,
	"user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_reactions_pkey" PRIMARY KEY("message_id","emoji","user_id"),
	CONSTRAINT "message_reactions_emoji_check" CHECK (octet_length("emoji") between 1 and 128)
);
--> statement-breakpoint
CREATE INDEX "message_reactions_user_id_idx" ON "message_reactions" ("user_id");--> statement-breakpoint
ALTER TABLE "message_reactions" ADD CONSTRAINT "message_reactions_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "message_reactions" ADD CONSTRAINT "message_reactions_message_fkey" FOREIGN KEY ("message_id","channel_id") REFERENCES "messages"("id","channel_id") ON DELETE CASCADE;