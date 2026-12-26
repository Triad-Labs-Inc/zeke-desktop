CREATE TABLE "message_drafts" (
	"workspace_id" uuid,
	"user_id" text,
	"id" uuid,
	"channel_id" uuid,
	"parent_message_id" uuid,
	"text" text NOT NULL,
	"picked" jsonb DEFAULT '[]' NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "message_drafts_pkey" PRIMARY KEY("workspace_id","user_id","id"),
	CONSTRAINT "message_drafts_ended_check" CHECK (case when "ended_at" is null then "channel_id" is not null
        else "channel_id" is null and "parent_message_id" is null
          and "text" = '' and "picked" = '[]'::jsonb end)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "message_drafts_box_idx" ON "message_drafts" ("workspace_id","user_id","channel_id",coalesce("parent_message_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "ended_at" is null;--> statement-breakpoint
CREATE INDEX "message_drafts_channel_id_idx" ON "message_drafts" ("channel_id");--> statement-breakpoint
CREATE INDEX "message_drafts_parent_message_id_idx" ON "message_drafts" ("parent_message_id") WHERE "parent_message_id" is not null;--> statement-breakpoint
CREATE INDEX "message_drafts_ended_at_idx" ON "message_drafts" ("ended_at") WHERE "ended_at" is not null;--> statement-breakpoint
ALTER TABLE "message_drafts" ADD CONSTRAINT "message_drafts_workspace_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "message_drafts" ADD CONSTRAINT "message_drafts_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "message_drafts" ADD CONSTRAINT "message_drafts_parent_fkey" FOREIGN KEY ("parent_message_id","channel_id") REFERENCES "messages"("id","channel_id") ON DELETE CASCADE;