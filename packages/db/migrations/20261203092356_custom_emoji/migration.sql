CREATE TABLE "custom_emoji" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"added_by_user_id" text,
	"source" text NOT NULL,
	"kind" text NOT NULL,
	"size" integer NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"animated" boolean NOT NULL,
	"status" text DEFAULT 'storing' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removing_at" timestamp with time zone,
	CONSTRAINT "custom_emoji_source_check" CHECK ("source" in ('zeke', 'slack')),
	CONSTRAINT "custom_emoji_kind_check" CHECK ("kind" in ('png', 'jpeg', 'gif', 'webp')),
	CONSTRAINT "custom_emoji_status_check" CHECK ("status" in ('storing', 'ready', 'removing')),
	CONSTRAINT "custom_emoji_size_check" CHECK ("size" between 1 and 262144),
	CONSTRAINT "custom_emoji_sides_check" CHECK ("width" between 1 and 512 and "height" between 1 and 512),
	CONSTRAINT "custom_emoji_removing_check" CHECK (("status" = 'removing') = ("removing_at" is not null)),
	CONSTRAINT "custom_emoji_added_by_check" CHECK ("source" = 'zeke' or "added_by_user_id" is null)
);
--> statement-breakpoint
CREATE TABLE "custom_emoji_names" (
	"workspace_id" uuid,
	"name" text,
	"emoji_id" uuid NOT NULL,
	"alias" boolean NOT NULL,
	CONSTRAINT "custom_emoji_names_pkey" PRIMARY KEY("workspace_id","name"),
	CONSTRAINT "custom_emoji_names_name_check" CHECK ("name" ~ '^[a-z0-9_-]{1,30}$')
);
--> statement-breakpoint
CREATE TABLE "slack_emoji_import_items" (
	"import_id" uuid,
	"name" text,
	"aliases" jsonb NOT NULL,
	"url" text NOT NULL,
	"emoji_id" uuid,
	"claimed_until" timestamp with time zone,
	CONSTRAINT "slack_emoji_import_items_pkey" PRIMARY KEY("import_id","name")
);
--> statement-breakpoint
CREATE TABLE "slack_emoji_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"started_by_user_id" text,
	"state" text DEFAULT 'running' NOT NULL,
	"total" integer NOT NULL,
	"added" integer DEFAULT 0 NOT NULL,
	"skipped_clash" integer DEFAULT 0 NOT NULL,
	"skipped_name" integer DEFAULT 0 NOT NULL,
	"skipped_too_large" integer DEFAULT 0 NOT NULL,
	"skipped_unsupported" integer DEFAULT 0 NOT NULL,
	"skipped_limit" integer DEFAULT 0 NOT NULL,
	"skipped_failed" integer DEFAULT 0 NOT NULL,
	"left_out" jsonb DEFAULT '[]' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"moved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "slack_emoji_imports_state_check" CHECK ("state" in ('running', 'done')),
	CONSTRAINT "slack_emoji_imports_finished_check" CHECK (("state" = 'done') = ("finished_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "slack_emoji_names" (
	"workspace_id" uuid,
	"name" text,
	"removed_at" timestamp with time zone,
	CONSTRAINT "slack_emoji_names_pkey" PRIMARY KEY("workspace_id","name"),
	CONSTRAINT "slack_emoji_names_name_check" CHECK ("name" ~ '^[a-z0-9_-]{1,30}$')
);
--> statement-breakpoint
CREATE INDEX "custom_emoji_workspace_idx" ON "custom_emoji" ("workspace_id","created_at") WHERE "status" <> 'removing';--> statement-breakpoint
CREATE INDEX "custom_emoji_storing_idx" ON "custom_emoji" ("created_at") WHERE "status" = 'storing';--> statement-breakpoint
CREATE INDEX "custom_emoji_removing_idx" ON "custom_emoji" ("removing_at") WHERE "status" = 'removing';--> statement-breakpoint
CREATE INDEX "custom_emoji_added_by_idx" ON "custom_emoji" ("added_by_user_id");--> statement-breakpoint
CREATE INDEX "custom_emoji_names_emoji_idx" ON "custom_emoji_names" ("emoji_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_emoji_imports_running_idx" ON "slack_emoji_imports" ("workspace_id") WHERE "state" = 'running';--> statement-breakpoint
CREATE INDEX "slack_emoji_imports_workspace_idx" ON "slack_emoji_imports" ("workspace_id","started_at");--> statement-breakpoint
CREATE INDEX "slack_emoji_imports_moved_idx" ON "slack_emoji_imports" ("moved_at") WHERE "state" = 'running';--> statement-breakpoint
CREATE INDEX "slack_emoji_imports_started_by_idx" ON "slack_emoji_imports" ("started_by_user_id");--> statement-breakpoint
ALTER TABLE "custom_emoji" ADD CONSTRAINT "custom_emoji_added_by_user_id_users_id_fkey" FOREIGN KEY ("added_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "custom_emoji_names" ADD CONSTRAINT "custom_emoji_names_emoji_id_custom_emoji_id_fkey" FOREIGN KEY ("emoji_id") REFERENCES "custom_emoji"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_emoji_import_items" ADD CONSTRAINT "slack_emoji_import_items_import_id_slack_emoji_imports_id_fkey" FOREIGN KEY ("import_id") REFERENCES "slack_emoji_imports"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_emoji_imports" ADD CONSTRAINT "slack_emoji_imports_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_emoji_imports" ADD CONSTRAINT "slack_emoji_imports_started_by_user_id_users_id_fkey" FOREIGN KEY ("started_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_emoji_names" ADD CONSTRAINT "slack_emoji_names_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;