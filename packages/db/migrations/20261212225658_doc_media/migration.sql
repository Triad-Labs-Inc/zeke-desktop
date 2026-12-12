CREATE TABLE "doc_images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"doc_id" uuid,
	"uploader_user_id" text,
	"r2_key" text NOT NULL,
	"mime_type" text NOT NULL,
	"size" integer NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removing_at" timestamp with time zone,
	CONSTRAINT "doc_images_r2_key_check" CHECK ("r2_key" = 'doc-images/' || "workspace_id"::text || '/' || "id"::text),
	CONSTRAINT "doc_images_mime_type_check" CHECK ("mime_type" in ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
	CONSTRAINT "doc_images_size_check" CHECK ("size" between 1 and 26214400),
	CONSTRAINT "doc_images_sides_check" CHECK ("width" between 1 and 65535 and "height" between 1 and 65535 and "width"::bigint * "height" <= 50000000),
	CONSTRAINT "doc_images_status_check" CHECK ("status" in ('ready', 'removing')),
	CONSTRAINT "doc_images_removing_check" CHECK (("status" = 'removing') = ("removing_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "doc_link_previews" (
	"workspace_id" uuid,
	"doc_id" uuid,
	"page_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_link_previews_pkey" PRIMARY KEY("workspace_id","doc_id","page_id")
);
--> statement-breakpoint
ALTER TABLE "doc_comments" ADD COLUMN "target_block_id" text;--> statement-breakpoint
ALTER TABLE "link_preview_pages" ADD COLUMN "id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "link_preview_pages" ADD CONSTRAINT "link_preview_pages_id_workspace_id_key" UNIQUE("id","workspace_id");--> statement-breakpoint
CREATE INDEX "doc_images_doc_id_idx" ON "doc_images" ("doc_id") WHERE "doc_id" is not null;--> statement-breakpoint
CREATE INDEX "doc_images_removing_idx" ON "doc_images" ("removing_at") WHERE "status" = 'removing';--> statement-breakpoint
CREATE INDEX "doc_images_orphan_idx" ON "doc_images" ("created_at") WHERE "doc_id" is null and "status" <> 'removing';--> statement-breakpoint
CREATE INDEX "doc_images_uploader_user_id_idx" ON "doc_images" ("uploader_user_id") WHERE "uploader_user_id" is not null;--> statement-breakpoint
CREATE INDEX "doc_link_previews_page_id_idx" ON "doc_link_previews" ("page_id","workspace_id");--> statement-breakpoint
ALTER TABLE "doc_images" ADD CONSTRAINT "doc_images_doc_id_docs_id_fkey" FOREIGN KEY ("doc_id") REFERENCES "docs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "doc_images" ADD CONSTRAINT "doc_images_uploader_user_id_users_id_fkey" FOREIGN KEY ("uploader_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "doc_link_previews" ADD CONSTRAINT "doc_link_previews_doc_fkey" FOREIGN KEY ("doc_id","workspace_id") REFERENCES "docs"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_link_previews" ADD CONSTRAINT "doc_link_previews_page_fkey" FOREIGN KEY ("page_id","workspace_id") REFERENCES "link_preview_pages"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_comments" ADD CONSTRAINT "doc_comments_target_block_id_check" CHECK ("target_block_id" is null or "target_block_id" ~ '^[A-Za-z0-9_-]{1,64}$');--> statement-breakpoint
ALTER TABLE "doc_blocks" DROP CONSTRAINT "doc_blocks_kind_check", ADD CONSTRAINT "doc_blocks_kind_check" CHECK ("kind" in ('paragraph', 'heading1', 'heading2', 'heading3', 'bulletItem', 'orderedItem', 'taskItem', 'blockquote', 'codeBlock', 'horizontalRule', 'image', 'linkPreview'));