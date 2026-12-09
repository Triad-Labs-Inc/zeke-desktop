CREATE TABLE "push_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" text NOT NULL,
	"platform" text NOT NULL,
	"token" text NOT NULL,
	"environment" text NOT NULL,
	"bundle_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_devices_platform_environment_token_key" UNIQUE("platform","environment","token"),
	CONSTRAINT "push_devices_platform_check" CHECK ("platform" in ('ios', 'android')),
	CONSTRAINT "push_devices_environment_check" CHECK ("environment" in ('production', 'sandbox')),
	CONSTRAINT "push_devices_token_check" CHECK (char_length("token") between 1 and 512),
	CONSTRAINT "push_devices_bundle_id_check" CHECK (char_length("bundle_id") between 1 and 255)
);
--> statement-breakpoint
CREATE INDEX "push_devices_user_id_last_seen_at_idx" ON "push_devices" ("user_id","last_seen_at");--> statement-breakpoint
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;