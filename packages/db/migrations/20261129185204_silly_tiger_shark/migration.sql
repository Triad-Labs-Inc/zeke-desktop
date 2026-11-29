CREATE TABLE "notification_settings" (
	"user_id" text PRIMARY KEY,
	"notify_about" text DEFAULT 'direct-and-mentions' NOT NULL,
	"show_message" boolean DEFAULT true NOT NULL,
	"play_sound" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_settings_notify_about_check" CHECK ("notify_about" in ('all', 'direct-and-mentions', 'nothing'))
);
--> statement-breakpoint
ALTER TABLE "channel_members" ADD COLUMN "notify" text DEFAULT 'usual' NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_settings" ADD CONSTRAINT "notification_settings_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_notify_check" CHECK ("notify" in ('usual', 'all', 'mentions', 'nothing'));