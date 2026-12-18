ALTER TABLE "doc_images" ADD COLUMN "publish_doc_id" uuid;--> statement-breakpoint
ALTER TABLE "doc_images" ADD COLUMN "publish_slot" uuid;--> statement-breakpoint
CREATE INDEX "doc_images_publish_doc_id_idx" ON "doc_images" ("publish_doc_id") WHERE "publish_doc_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "doc_images_publish_slot_uidx" ON "doc_images" ("publish_doc_id","publish_slot") WHERE "publish_doc_id" is not null and "status" <> 'removing';--> statement-breakpoint
ALTER TABLE "doc_images" ADD CONSTRAINT "doc_images_publish_doc_id_space_publishes_doc_id_fkey" FOREIGN KEY ("publish_doc_id") REFERENCES "space_publishes"("doc_id") ON DELETE SET NULL;