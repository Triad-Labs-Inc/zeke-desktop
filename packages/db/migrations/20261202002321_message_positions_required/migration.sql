ALTER TABLE "messages" ALTER COLUMN "position" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_channel_id_position_key" UNIQUE("channel_id","position");