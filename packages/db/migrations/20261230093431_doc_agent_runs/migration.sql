CREATE TABLE "doc_agent_run_calls" (
	"doc_id" uuid,
	"call_id" uuid,
	"workspace_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"seq" integer,
	"changes" text,
	"byte_length" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_agent_run_calls_pkey" PRIMARY KEY("doc_id","call_id"),
	CONSTRAINT "doc_agent_run_calls_settled_check" CHECK (("seq" is null) = ("changes" is null) and ("seq" is null) = ("byte_length" is null) and "byte_length" >= 0)
);
--> statement-breakpoint
CREATE TABLE "doc_agent_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"doc_id" uuid NOT NULL,
	"user_id" text,
	"run_key" text NOT NULL,
	"agent" text NOT NULL,
	"summary" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undone_at" timestamp with time zone,
	"undone_by_user_id" text,
	"undone" text,
	"undone_marks" text,
	"undone_editor_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	CONSTRAINT "doc_agent_runs_id_doc_id_workspace_id_key" UNIQUE("id","doc_id","workspace_id"),
	CONSTRAINT "doc_agent_runs_run_key_check" CHECK (char_length("run_key") between 1 and 200),
	CONSTRAINT "doc_agent_runs_agent_check" CHECK (char_length("agent") between 1 and 64),
	CONSTRAINT "doc_agent_runs_undone_check" CHECK (("undone_at" is null) = ("undone" is null) and ("undone_at" is null) = ("undone_marks" is null) and ("undone_by_user_id" is null or "undone_at" is not null))
);
--> statement-breakpoint
CREATE INDEX "doc_agent_run_calls_run_id_seq_idx" ON "doc_agent_run_calls" ("run_id","seq");--> statement-breakpoint
CREATE INDEX "doc_agent_runs_doc_id_changed_at_idx" ON "doc_agent_runs" ("doc_id","changed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "doc_agent_runs_open_run_idx" ON "doc_agent_runs" ("doc_id","user_id","run_key") WHERE "undone_at" is null;--> statement-breakpoint
CREATE INDEX "doc_agent_runs_user_id_idx" ON "doc_agent_runs" ("user_id");--> statement-breakpoint
CREATE INDEX "doc_agent_runs_undone_by_user_id_idx" ON "doc_agent_runs" ("undone_by_user_id") WHERE "undone_by_user_id" is not null;--> statement-breakpoint
ALTER TABLE "doc_agent_run_calls" ADD CONSTRAINT "doc_agent_run_calls_run_fkey" FOREIGN KEY ("run_id","doc_id","workspace_id") REFERENCES "doc_agent_runs"("id","doc_id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_agent_runs" ADD CONSTRAINT "doc_agent_runs_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_agent_runs" ADD CONSTRAINT "doc_agent_runs_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "doc_agent_runs" ADD CONSTRAINT "doc_agent_runs_undone_by_user_id_users_id_fkey" FOREIGN KEY ("undone_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "doc_agent_runs" ADD CONSTRAINT "doc_agent_runs_doc_fkey" FOREIGN KEY ("doc_id","workspace_id") REFERENCES "docs"("id","workspace_id") ON DELETE CASCADE;