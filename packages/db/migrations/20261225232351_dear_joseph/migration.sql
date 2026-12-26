CREATE TABLE "space_folders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"name" text NOT NULL,
	"position" text COLLATE "C",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_folders_id_workspace_id_space_id_key" UNIQUE("id","workspace_id","space_id"),
	CONSTRAINT "space_folders_name_check" CHECK ("name" = btrim("name") and char_length("name") between 1 and 100)
);
--> statement-breakpoint
ALTER TABLE "doc_folders" ADD COLUMN "position" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "docs" ADD COLUMN "space_folder_id" uuid;--> statement-breakpoint
ALTER TABLE "docs" ADD COLUMN "position" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "space_members" ADD COLUMN "position" text COLLATE "C";--> statement-breakpoint
CREATE INDEX "docs_workspace_id_space_folder_id_idx" ON "docs" ("workspace_id","space_folder_id") WHERE "space_folder_id" is not null;--> statement-breakpoint
CREATE INDEX "space_folders_space_id_workspace_id_idx" ON "space_folders" ("space_id","workspace_id");--> statement-breakpoint
ALTER TABLE "docs" ADD CONSTRAINT "docs_space_folder_fkey" FOREIGN KEY ("space_folder_id","workspace_id","space_id") REFERENCES "space_folders"("id","workspace_id","space_id");--> statement-breakpoint
ALTER TABLE "space_folders" ADD CONSTRAINT "space_folders_space_fkey" FOREIGN KEY ("space_id","workspace_id") REFERENCES "spaces"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "docs" ADD CONSTRAINT "docs_space_folder_check" CHECK ("space_folder_id" is null or "space_id" is not null);