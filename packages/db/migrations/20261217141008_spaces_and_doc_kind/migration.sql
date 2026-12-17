CREATE TABLE "space_members" (
	"space_id" uuid,
	"workspace_id" uuid NOT NULL,
	"user_id" text,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_members_pkey" PRIMARY KEY("space_id","user_id"),
	CONSTRAINT "space_members_role_check" CHECK ("role" in ('view', 'comment', 'edit'))
);
--> statement-breakpoint
CREATE TABLE "spaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"created_by" text,
	"name" text NOT NULL,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spaces_id_workspace_id_key" UNIQUE("id","workspace_id"),
	CONSTRAINT "spaces_name_check" CHECK ("name" = btrim("name") and char_length("name") between 1 and 100),
	CONSTRAINT "spaces_description_check" CHECK ("description" = btrim("description") and char_length("description") between 1 and 500)
);
--> statement-breakpoint
ALTER TABLE "docs" ADD COLUMN "space_id" uuid;--> statement-breakpoint
ALTER TABLE "docs" ADD COLUMN "kind" text DEFAULT 'doc' NOT NULL;--> statement-breakpoint
CREATE INDEX "docs_workspace_id_space_id_updated_at_idx" ON "docs" ("workspace_id","space_id","updated_at") WHERE "space_id" is not null;--> statement-breakpoint
CREATE INDEX "space_members_workspace_id_user_id_idx" ON "space_members" ("workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "spaces_workspace_id_idx" ON "spaces" ("workspace_id");--> statement-breakpoint
CREATE INDEX "spaces_created_by_idx" ON "spaces" ("created_by") WHERE "created_by" is not null;--> statement-breakpoint
ALTER TABLE "docs" ADD CONSTRAINT "docs_space_fkey" FOREIGN KEY ("space_id","workspace_id") REFERENCES "spaces"("id","workspace_id");--> statement-breakpoint
ALTER TABLE "space_members" ADD CONSTRAINT "space_members_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "space_members" ADD CONSTRAINT "space_members_space_fkey" FOREIGN KEY ("space_id","workspace_id") REFERENCES "spaces"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "space_members" ADD CONSTRAINT "space_members_workspace_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "spaces" ADD CONSTRAINT "spaces_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "spaces" ADD CONSTRAINT "spaces_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "docs" ADD CONSTRAINT "docs_kind_check" CHECK ("kind" in ('doc', 'slides', 'sheets'));