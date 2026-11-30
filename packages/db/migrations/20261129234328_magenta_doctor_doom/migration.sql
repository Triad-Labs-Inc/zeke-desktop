ALTER TABLE "messages" ADD COLUMN "edited_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "change" bigint;--> statement-breakpoint
CREATE UNIQUE INDEX "messages_channel_id_change_idx" ON "messages" ("channel_id","change") WHERE "change" is not null;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_change_check" CHECK ("change" >= 1);