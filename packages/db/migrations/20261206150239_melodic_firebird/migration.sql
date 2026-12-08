ALTER TABLE "workspaces" ADD COLUMN "icon_key" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "icon_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "icon_dismissed" boolean DEFAULT false NOT NULL;