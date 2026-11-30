CREATE TABLE "message_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"uploader_user_id" text,
	"name" text NOT NULL,
	"size" bigint NOT NULL,
	"kind" text,
	"width" integer,
	"height" integer,
	"preview_size" integer,
	"preview_kind" text,
	"preview_number" smallint,
	"status" text DEFAULT 'uploading' NOT NULL,
	"upload_id" text,
	"pieces" jsonb DEFAULT '{}' NOT NULL,
	"piece_writes" integer DEFAULT 0 NOT NULL,
	"preview_writes" smallint DEFAULT 0 NOT NULL,
	"installation_id" uuid,
	"message_id" uuid,
	"position" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attached_at" timestamp with time zone,
	"removing_at" timestamp with time zone,
	CONSTRAINT "message_files_size_check" CHECK ("size" between 1 and 104857600),
	CONSTRAINT "message_files_kind_check" CHECK ("kind" in ('png', 'jpeg', 'gif', 'webp')),
	CONSTRAINT "message_files_status_check" CHECK ("status" in ('uploading', 'ready', 'removing')),
	CONSTRAINT "message_files_image_check" CHECK (("width" is null) = ("height" is null) and ("width" is null or ("width" between 1 and 65535 and "height" between 1 and 65535))),
	CONSTRAINT "message_files_dimensions_check" CHECK ("status" <> 'ready' or "kind" is not null or "width" is null),
	CONSTRAINT "message_files_preview_check" CHECK (("preview_size" is null) = ("preview_kind" is null) and ("preview_size" is null) = ("preview_number" is null) and ("preview_size" is null or ("kind" is not null and "preview_size" between 1 and 262144 and "preview_kind" in ('png', 'jpeg', 'webp') and "preview_number" between 1 and "preview_writes"))),
	CONSTRAINT "message_files_attached_check" CHECK (("message_id" is null) = ("position" is null) and ("message_id" is null) = ("attached_at" is null) and ("position" is null or "position" between 0 and 9) and ("message_id" is null or "status" <> 'uploading')),
	CONSTRAINT "message_files_writes_check" CHECK ("piece_writes" >= 0 and "preview_writes" between 0 and 5),
	CONSTRAINT "message_files_removing_check" CHECK (("status" = 'removing') = ("removing_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "file_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "files_not_copied" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "message_files_message_idx" ON "message_files" ("message_id","position") WHERE "message_id" is not null;--> statement-breakpoint
CREATE INDEX "message_files_uploader_idx" ON "message_files" ("uploader_user_id","created_at");--> statement-breakpoint
CREATE INDEX "message_files_open_idx" ON "message_files" ("uploader_user_id") WHERE "message_id" is null and "status" <> 'removing';--> statement-breakpoint
CREATE INDEX "message_files_unsent_idx" ON "message_files" ("created_at") WHERE "message_id" is null and "status" <> 'removing';--> statement-breakpoint
CREATE INDEX "message_files_removing_idx" ON "message_files" ("removing_at") WHERE "status" = 'removing';--> statement-breakpoint
CREATE INDEX "messages_deleted_with_files_idx" ON "messages" ("deleted_at") WHERE "deleted_at" is not null and "file_count" > 0;--> statement-breakpoint
ALTER TABLE "message_files" ADD CONSTRAINT "message_files_uploader_user_id_users_id_fkey" FOREIGN KEY ("uploader_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "message_files" ADD CONSTRAINT "message_files_message_fkey" FOREIGN KEY ("message_id","channel_id") REFERENCES "messages"("id","channel_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_file_count_check" CHECK ("file_count" between 0 and 10);--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_files_not_copied_check" CHECK ("files_not_copied" between 0 and 10);