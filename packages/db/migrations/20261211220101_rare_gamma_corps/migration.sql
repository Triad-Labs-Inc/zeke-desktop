CREATE TABLE "doc_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"doc_id" uuid NOT NULL,
	"version_number" integer NOT NULL,
	"title" text NOT NULL,
	"format_version" integer NOT NULL,
	"snapshot" bytea NOT NULL,
	"byte_length" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "doc_versions_version_number_check" CHECK ("version_number" >= 1),
	CONSTRAINT "doc_versions_format_version_check" CHECK ("format_version" >= 1),
	CONSTRAINT "doc_versions_byte_length_check" CHECK ("byte_length" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "doc_versions_doc_id_version_number_idx" ON "doc_versions" ("doc_id","version_number");--> statement-breakpoint
CREATE INDEX "doc_versions_workspace_id_doc_id_version_number_idx" ON "doc_versions" ("workspace_id","doc_id","version_number");--> statement-breakpoint
ALTER TABLE "doc_versions" ADD CONSTRAINT "doc_versions_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_versions" ADD CONSTRAINT "doc_versions_doc_fkey" FOREIGN KEY ("doc_id","workspace_id") REFERENCES "docs"("id","workspace_id") ON DELETE CASCADE;