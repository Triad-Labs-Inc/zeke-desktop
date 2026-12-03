CREATE TABLE "link_preview_user_reads" (
	"user_id" text,
	"kind" text,
	"window_started_at" timestamp with time zone NOT NULL,
	"taken" integer NOT NULL,
	CONSTRAINT "link_preview_user_reads_pkey" PRIMARY KEY("user_id","kind"),
	CONSTRAINT "link_preview_user_reads_kind_check" CHECK ("kind" in ('page', 'picture')),
	CONSTRAINT "link_preview_user_reads_taken_check" CHECK ("taken" >= 1)
);
--> statement-breakpoint
ALTER TABLE "link_preview_pages" ADD COLUMN "sweep_checked_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "link_preview_pages_sweep_idx" ON "link_preview_pages" ("sweep_checked_at" NULLS FIRST);--> statement-breakpoint
CREATE INDEX "link_preview_user_reads_window_idx" ON "link_preview_user_reads" ("window_started_at");--> statement-breakpoint
CREATE INDEX "messages_link_previews_idx" ON "messages" USING gin ("link_previews" jsonb_path_ops) WHERE "link_previews" is not null;--> statement-breakpoint
ALTER TABLE "link_preview_user_reads" ADD CONSTRAINT "link_preview_user_reads_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;