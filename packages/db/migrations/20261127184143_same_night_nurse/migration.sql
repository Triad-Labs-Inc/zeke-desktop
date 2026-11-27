CREATE TABLE "channel_members" (
	"channel_id" uuid,
	"workspace_id" uuid NOT NULL,
	"user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_members_pkey" PRIMARY KEY("channel_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"visibility" text NOT NULL,
	"is_general" boolean DEFAULT false NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channels_id_workspace_id_key" UNIQUE("id","workspace_id"),
	CONSTRAINT "channels_visibility_check" CHECK ("visibility" in ('public', 'private')),
	CONSTRAINT "channels_general_check" CHECK (not "is_general" or ("visibility" = 'public' and "name" = 'general'))
);
--> statement-breakpoint
CREATE INDEX "channel_members_workspace_id_user_id_idx" ON "channel_members" ("workspace_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "channels_workspace_id_name_idx" ON "channels" ("workspace_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "channels_one_general_idx" ON "channels" ("workspace_id") WHERE "is_general";--> statement-breakpoint
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_workspace_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;