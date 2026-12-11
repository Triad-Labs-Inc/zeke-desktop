CREATE TABLE "doc_access" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"doc_id" uuid NOT NULL,
	"user_id" text,
	"channel_id" uuid,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_access_role_check" CHECK ("role" in ('view', 'comment', 'edit')),
	CONSTRAINT "doc_access_target_check" CHECK (("user_id" is not null and "channel_id" is null) or ("user_id" is null and "channel_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "doc_folders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_folders_id_workspace_id_owner_id_key" UNIQUE("id","workspace_id","owner_id"),
	CONSTRAINT "doc_folders_name_check" CHECK ("name" = btrim("name") and char_length("name") between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE "docs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"folder_id" uuid,
	"title" text DEFAULT '' NOT NULL,
	"format_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "docs_id_workspace_id_key" UNIQUE("id","workspace_id"),
	CONSTRAINT "docs_title_check" CHECK ("title" = btrim("title") and char_length("title") <= 200),
	CONSTRAINT "docs_format_version_check" CHECK ("format_version" >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "doc_access_doc_id_user_id_idx" ON "doc_access" ("doc_id","user_id") WHERE "user_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "doc_access_doc_id_channel_id_idx" ON "doc_access" ("doc_id","channel_id") WHERE "channel_id" is not null;--> statement-breakpoint
CREATE INDEX "doc_access_doc_id_idx" ON "doc_access" ("doc_id");--> statement-breakpoint
CREATE INDEX "doc_access_workspace_id_user_id_idx" ON "doc_access" ("workspace_id","user_id") WHERE "user_id" is not null;--> statement-breakpoint
CREATE INDEX "doc_access_workspace_id_channel_id_idx" ON "doc_access" ("workspace_id","channel_id") WHERE "channel_id" is not null;--> statement-breakpoint
CREATE INDEX "doc_folders_workspace_id_owner_id_name_idx" ON "doc_folders" ("workspace_id","owner_id","name");--> statement-breakpoint
CREATE INDEX "docs_workspace_id_owner_id_updated_at_idx" ON "docs" ("workspace_id","owner_id","updated_at");--> statement-breakpoint
CREATE INDEX "docs_workspace_id_folder_id_idx" ON "docs" ("workspace_id","folder_id") WHERE "folder_id" is not null;--> statement-breakpoint
ALTER TABLE "doc_access" ADD CONSTRAINT "doc_access_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_access" ADD CONSTRAINT "doc_access_doc_fkey" FOREIGN KEY ("doc_id","workspace_id") REFERENCES "docs"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_access" ADD CONSTRAINT "doc_access_workspace_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_access" ADD CONSTRAINT "doc_access_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_folders" ADD CONSTRAINT "doc_folders_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_folders" ADD CONSTRAINT "doc_folders_owner_id_users_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "docs" ADD CONSTRAINT "docs_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "docs" ADD CONSTRAINT "docs_owner_id_users_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "docs" ADD CONSTRAINT "docs_folder_fkey" FOREIGN KEY ("folder_id","workspace_id","owner_id") REFERENCES "doc_folders"("id","workspace_id","owner_id");