CREATE TABLE "channel_favorites" (
	"channel_id" uuid,
	"workspace_id" uuid NOT NULL,
	"user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_favorites_pkey" PRIMARY KEY("channel_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "channel_favorites" ADD CONSTRAINT "channel_favorites_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "channel_favorites" ADD CONSTRAINT "channel_favorites_channel_member_fkey" FOREIGN KEY ("channel_id","user_id") REFERENCES "channel_members"("channel_id","user_id") ON DELETE CASCADE;