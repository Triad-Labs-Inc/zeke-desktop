CREATE TABLE "link_preview_pages" (
	"workspace_id" uuid,
	"url" text,
	"state" text NOT NULL,
	"fetching_since" timestamp with time zone,
	"fetched_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"site_name" text,
	"title" text,
	"description" text,
	"image_url" text,
	"icon_url" text,
	"image_width" integer,
	"image_height" integer,
	CONSTRAINT "link_preview_pages_pkey" PRIMARY KEY("workspace_id","url"),
	CONSTRAINT "link_preview_pages_state_check" CHECK ("state" in ('loading', 'ready', 'none')),
	CONSTRAINT "link_preview_pages_url_check" CHECK (char_length("url") <= 2000)
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "link_previews" jsonb;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "link_previews" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "link_preview_pages" ADD CONSTRAINT "link_preview_pages_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;