ALTER TABLE "cabricode_environment_links" ADD COLUMN "accepts_dispatches" boolean;--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD COLUMN "max_concurrent_dispatches" integer DEFAULT 4 NOT NULL;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatch_rules" ADD COLUMN "max_concurrent" integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatch_rules" ADD COLUMN "schedule_json" jsonb;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatch_rules" ADD COLUMN "next_run_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatch_rules" ADD COLUMN "schedule_issue_id" uuid;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" ADD COLUMN "result_text" text;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" ADD COLUMN "pull_request_urls_json" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" ADD COLUMN "comment_id" uuid;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" ADD COLUMN "reply_url_encrypted" text;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" ADD COLUMN "machine_key" text;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" ADD COLUMN "last_reported_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cabricode_org_budgets" ADD COLUMN "pause_automation" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "cabricode_issue_dispatch_rules_due" ON "cabricode_issue_dispatch_rules" ("next_run_at") WHERE "next_run_at" is not null;--> statement-breakpoint
CREATE INDEX "cabricode_issue_dispatch_rules_issue" ON "cabricode_issue_dispatch_rules" ("schedule_issue_id");--> statement-breakpoint
CREATE INDEX "cabricode_issue_dispatches_comment" ON "cabricode_issue_dispatches" ("comment_id");--> statement-breakpoint
CREATE INDEX "cabricode_issue_dispatches_reply" ON "cabricode_issue_dispatches" ("created_at") WHERE "reply_url_encrypted" is not null;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatch_rules" ADD CONSTRAINT "cabricode_issue_dispatch_rules_cLjXbsABnKiN_fkey" FOREIGN KEY ("schedule_issue_id") REFERENCES "cabricode_issues"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" ADD CONSTRAINT "cabricode_issue_dispatches_BnXoyWapBp0L_fkey" FOREIGN KEY ("comment_id") REFERENCES "cabricode_issue_comments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD CONSTRAINT "cabricode_environment_links_concurrent" CHECK ("max_concurrent_dispatches" between 1 and 50);--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatch_rules" ADD CONSTRAINT "cabricode_issue_dispatch_rules_schedule" CHECK (("trigger_type" = 'schedule') = ("schedule_json" is not null));--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatch_rules" ADD CONSTRAINT "cabricode_issue_dispatch_rules_concurrent" CHECK ("max_concurrent" between 1 and 50);--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" ADD CONSTRAINT "cabricode_issue_dispatches_result" CHECK (length("result_text") <= 2000);--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatch_rules" DROP CONSTRAINT "cabricode_issue_dispatch_rules_trigger", ADD CONSTRAINT "cabricode_issue_dispatch_rules_trigger" CHECK ("trigger_type" in ('manual', 'issue_created', 'label_added', 'schedule'));--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" DROP CONSTRAINT "cabricode_issue_dispatches_status", ADD CONSTRAINT "cabricode_issue_dispatches_status" CHECK ("status" in ('queued', 'dispatched', 'running', 'waiting', 'completed', 'finished', 'failed', 'cancelled', 'skipped', 'lost'));--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" DROP CONSTRAINT "cabricode_issue_dispatches_source", ADD CONSTRAINT "cabricode_issue_dispatches_source" CHECK ("trigger_source" in ('manual', 'auto_rule', 'chatops', 'schedule'));