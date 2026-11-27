CREATE TABLE "workspace_invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"role" text NOT NULL,
	"code_hash" text NOT NULL UNIQUE,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now() + interval '7 days' NOT NULL,
	"revoked_at" timestamp with time zone,
	"used_at" timestamp with time zone,
	"guest_access_ends_at" timestamp with time zone,
	CONSTRAINT "workspace_invites_role_check" CHECK ("role" in ('admin', 'member', 'guest')),
	CONSTRAINT "workspace_invites_used_at_check" CHECK ("used_at" is null or "role" in ('admin', 'guest')),
	CONSTRAINT "workspace_invites_guest_access_ends_at_check" CHECK ("guest_access_ends_at" is null or "role" = 'guest')
);
--> statement-breakpoint
ALTER TABLE "workspace_members" ADD COLUMN "access_ends_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "workspace_invites_workspace_id_idx" ON "workspace_invites" ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_members_one_owner_idx" ON "workspace_members" ("workspace_id") WHERE "role" = 'owner';--> statement-breakpoint
ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_access_ends_at_check" CHECK ("access_ends_at" is null or "role" = 'guest');