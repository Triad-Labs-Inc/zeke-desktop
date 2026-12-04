ALTER TABLE "channels" ADD COLUMN "message_retention" text;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "retention_swept_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "message_retention" text;--> statement-breakpoint
CREATE INDEX "channels_message_retention_idx" ON "channels" ("workspace_id") WHERE "message_retention" is not null;--> statement-breakpoint
CREATE INDEX "messages_retention_idx" ON "messages" ("channel_id","created_at") WHERE "deleted_at" is null and "kind" = 'text';--> statement-breakpoint
CREATE INDEX "workspaces_message_retention_idx" ON "workspaces" ("id") WHERE "message_retention" is not null;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_message_retention_check" CHECK ("message_retention" is null or ("message_retention" in ('forever', '2y', '1y', '6m', '90d', '30d', '7d') and "kind" = 'channel'));--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_message_retention_check" CHECK ("message_retention" in ('2y', '1y', '6m', '90d', '30d', '7d'));