ALTER TABLE "push_devices" ADD COLUMN "session_id" text;--> statement-breakpoint
CREATE INDEX "push_devices_session_id_idx" ON "push_devices" ("session_id");--> statement-breakpoint
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_session_id_sessions_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE;