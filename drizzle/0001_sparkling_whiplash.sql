CREATE TYPE "public"."dm_gate_status" AS ENUM('AWAITING_ACTION', 'UNLOCKED', 'EXPIRED');--> statement-breakpoint
CREATE TABLE "dm_gate_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"instagram_account_id" uuid NOT NULL,
	"automation_id" uuid NOT NULL,
	"execution_id" uuid NOT NULL,
	"recipient_igsid" text,
	"status" "dm_gate_status" DEFAULT 'AWAITING_ACTION' NOT NULL,
	"check_attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "auth_account" ALTER COLUMN "issuer" SET DEFAULT 'credential';--> statement-breakpoint
ALTER TABLE "dm_gate_sessions" ADD CONSTRAINT "dm_gate_sessions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dm_gate_sessions" ADD CONSTRAINT "dm_gate_sessions_instagram_account_id_instagram_accounts_id_fk" FOREIGN KEY ("instagram_account_id") REFERENCES "public"."instagram_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dm_gate_sessions" ADD CONSTRAINT "dm_gate_sessions_automation_id_automations_id_fk" FOREIGN KEY ("automation_id") REFERENCES "public"."automations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dm_gate_sessions" ADD CONSTRAINT "dm_gate_sessions_execution_id_automation_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."automation_executions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dm_gate_sessions_execution_id_idx" ON "dm_gate_sessions" USING btree ("execution_id");--> statement-breakpoint
CREATE INDEX "dm_gate_sessions_recipient_igsid_idx" ON "dm_gate_sessions" USING btree ("instagram_account_id","recipient_igsid");