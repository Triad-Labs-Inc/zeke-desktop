ALTER TABLE "channels" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_description_check" CHECK ("description" is null or ("kind" = 'channel' and "description" = btrim("description") and char_length("description") between 1 and 250));--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_archived_check" CHECK ("archived_at" is null or ("kind" = 'channel' and not "is_general"));