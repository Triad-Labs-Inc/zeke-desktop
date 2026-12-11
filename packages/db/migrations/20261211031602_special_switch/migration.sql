CREATE TABLE "doc_blocks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"doc_id" uuid NOT NULL,
	"block_id" text NOT NULL,
	"kind" text NOT NULL,
	"position" integer NOT NULL,
	"text" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_blocks_kind_check" CHECK ("kind" in ('paragraph', 'heading1', 'heading2', 'heading3', 'bulletItem', 'orderedItem', 'taskItem', 'blockquote', 'codeBlock', 'horizontalRule')),
	CONSTRAINT "doc_blocks_position_check" CHECK ("position" >= 0)
);
--> statement-breakpoint
CREATE TABLE "doc_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"doc_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"block_count" integer NOT NULL,
	"blocks_added" integer NOT NULL,
	"blocks_updated" integer NOT NULL,
	"blocks_removed" integer NOT NULL,
	"changed_block_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_changes_seq_check" CHECK ("seq" >= 1),
	CONSTRAINT "doc_changes_kind_check" CHECK ("kind" in ('updated', 'shrink_blocked')),
	CONSTRAINT "doc_changes_counts_check" CHECK ("block_count" >= 0 and "blocks_added" >= 0 and "blocks_updated" >= 0 and "blocks_removed" >= 0),
	CONSTRAINT "doc_changes_changed_block_ids_check" CHECK (cardinality("changed_block_ids") <= 200)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "doc_blocks_doc_id_block_id_idx" ON "doc_blocks" ("doc_id","block_id");--> statement-breakpoint
CREATE UNIQUE INDEX "doc_blocks_doc_id_position_idx" ON "doc_blocks" ("doc_id","position");--> statement-breakpoint
CREATE INDEX "doc_blocks_workspace_id_doc_id_position_idx" ON "doc_blocks" ("workspace_id","doc_id","position");--> statement-breakpoint
CREATE INDEX "doc_blocks_search_idx" ON "doc_blocks" USING gin (to_tsvector('simple'::regconfig, regexp_replace("text", '[!-/:-@[-`{-~]+'::text, ' '::text, 'g'::text)));--> statement-breakpoint
CREATE UNIQUE INDEX "doc_changes_doc_id_seq_idx" ON "doc_changes" ("doc_id","seq");--> statement-breakpoint
CREATE INDEX "doc_changes_workspace_id_doc_id_seq_idx" ON "doc_changes" ("workspace_id","doc_id","seq");--> statement-breakpoint
CREATE INDEX "doc_changes_workspace_id_created_at_idx" ON "doc_changes" ("workspace_id","created_at");--> statement-breakpoint
ALTER TABLE "doc_blocks" ADD CONSTRAINT "doc_blocks_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_blocks" ADD CONSTRAINT "doc_blocks_doc_fkey" FOREIGN KEY ("doc_id","workspace_id") REFERENCES "docs"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_changes" ADD CONSTRAINT "doc_changes_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_changes" ADD CONSTRAINT "doc_changes_doc_fkey" FOREIGN KEY ("doc_id","workspace_id") REFERENCES "docs"("id","workspace_id") ON DELETE CASCADE;