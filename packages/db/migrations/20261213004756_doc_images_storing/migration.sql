ALTER TABLE "doc_images" ALTER COLUMN "status" SET DEFAULT 'storing';--> statement-breakpoint
CREATE INDEX "doc_images_storing_idx" ON "doc_images" ("created_at") WHERE "status" = 'storing';--> statement-breakpoint
ALTER TABLE "doc_images" DROP CONSTRAINT "doc_images_status_check", ADD CONSTRAINT "doc_images_status_check" CHECK ("status" in ('storing', 'ready', 'removing'));