CREATE TABLE "security_audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"service" text NOT NULL,
	"actor_id" text,
	"workspace_id" uuid,
	"target_resource_id" text,
	"action" text NOT NULL,
	"outcome" text NOT NULL,
	"correlation_id" text,
	"metadata" jsonb DEFAULT '{}' NOT NULL,
	CONSTRAINT "security_audit_events_outcome_check" CHECK ("outcome" in ('success', 'denied', 'failure')),
	CONSTRAINT "security_audit_events_metadata_object_check" CHECK (jsonb_typeof("metadata") = 'object')
);
--> statement-breakpoint
CREATE INDEX "security_audit_events_occurred_at_idx" ON "security_audit_events" ("occurred_at");--> statement-breakpoint
CREATE INDEX "security_audit_events_action_occurred_at_idx" ON "security_audit_events" ("action","occurred_at");--> statement-breakpoint
CREATE INDEX "security_audit_events_actor_occurred_at_idx" ON "security_audit_events" ("actor_id","occurred_at") WHERE "actor_id" is not null;--> statement-breakpoint
CREATE INDEX "security_audit_events_workspace_occurred_at_idx" ON "security_audit_events" ("workspace_id","occurred_at") WHERE "workspace_id" is not null;--> statement-breakpoint
CREATE INDEX "security_audit_events_target_occurred_at_idx" ON "security_audit_events" ("target_resource_id","occurred_at") WHERE "target_resource_id" is not null;