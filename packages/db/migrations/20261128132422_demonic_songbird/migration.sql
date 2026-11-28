CREATE TABLE "conversation_people" (
	"channel_id" uuid,
	"workspace_id" uuid NOT NULL,
	"user_id" text,
	"hidden_after_sequence" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_people_pkey" PRIMARY KEY("channel_id","user_id"),
	CONSTRAINT "conversation_people_hidden_after_sequence_check" CHECK ("hidden_after_sequence" >= -1)
);
--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "kind" text DEFAULT 'channel' NOT NULL;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "people_key" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "kind" text DEFAULT 'text' NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "event" jsonb;--> statement-breakpoint
ALTER TABLE "channels" ALTER COLUMN "name" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "channels_workspace_id_people_key_idx" ON "channels" ("workspace_id","people_key");--> statement-breakpoint
CREATE INDEX "conversation_people_workspace_id_user_id_idx" ON "conversation_people" ("workspace_id","user_id");--> statement-breakpoint
ALTER TABLE "conversation_people" ADD CONSTRAINT "conversation_people_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "conversation_people" ADD CONSTRAINT "conversation_people_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_kind_check" CHECK ("kind" in ('channel', 'conversation'));--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_kind_shape_check" CHECK (("kind" = 'channel' and "name" is not null and "people_key" is null) or ("kind" = 'conversation' and "name" is null and "people_key" is not null and "visibility" = 'private' and not "is_general"));--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_kind_check" CHECK ("kind" in ('text', 'people-added'));--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_event_check" CHECK (("kind" = 'text') = ("event" is null));