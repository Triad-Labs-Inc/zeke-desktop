CREATE TABLE "space_publishes" (
	"workspace_id" uuid,
	"user_id" text,
	"request_id" uuid,
	"space_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"doc_id" uuid DEFAULT gen_random_uuid() NOT NULL CONSTRAINT "space_publishes_doc_id_key" UNIQUE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "space_publishes_pkey" PRIMARY KEY("workspace_id","user_id","request_id"),
	CONSTRAINT "space_publishes_kind_check" CHECK ("kind" in ('doc', 'slides', 'sheets'))
);
--> statement-breakpoint
CREATE INDEX "space_publishes_space_id_workspace_id_idx" ON "space_publishes" ("space_id","workspace_id");--> statement-breakpoint
ALTER TABLE "space_publishes" ADD CONSTRAINT "space_publishes_space_fkey" FOREIGN KEY ("space_id","workspace_id") REFERENCES "spaces"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "space_publishes" ADD CONSTRAINT "space_publishes_workspace_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;