CREATE TABLE "document_versions" (
	"workspace_id" uuid,
	"channel_id" uuid,
	"document_id" uuid,
	"version" integer,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"author_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_versions_pkey" PRIMARY KEY("workspace_id","channel_id","document_id","version")
);
--> statement-breakpoint
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_author_id_users_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_gU0IAtuBo8Xa_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;