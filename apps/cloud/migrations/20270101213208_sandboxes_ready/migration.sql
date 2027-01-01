CREATE TABLE "cabricode_org_secrets" (
	"id" text PRIMARY KEY,
	"org_id" text NOT NULL,
	"team_id" uuid,
	"env_var_name" text NOT NULL,
	"secret_encrypted" text NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_org_secrets_name_form" CHECK ("env_var_name" ~ '^[A-Z][A-Z0-9_]{1,63}$')
);
--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD COLUMN "sandbox_instance_id" text;--> statement-breakpoint
ALTER TABLE "cabricode_host_requests" ADD COLUMN "sandbox_instance_id" text;--> statement-breakpoint
ALTER TABLE "cabricode_sandbox_instances" ADD COLUMN "enrollment_token_hash" text;--> statement-breakpoint
ALTER TABLE "cabricode_sandbox_instances" ADD COLUMN "enrollment_expires_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cabricode_sandbox_instances" ADD COLUMN "requester_signed_in_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cabricode_sandbox_instances" ADD COLUMN "requester_auth_method" text;--> statement-breakpoint
ALTER TABLE "cabricode_sandbox_instances" ADD COLUMN "network_limits" text;--> statement-breakpoint
CREATE INDEX "cabricode_environment_links_sandbox" ON "cabricode_environment_links" ("sandbox_instance_id") WHERE "sandbox_instance_id" is not null and "revoked_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_org_secrets_name" ON "cabricode_org_secrets" ("org_id",coalesce("team_id"::text, ''),"env_var_name");--> statement-breakpoint
CREATE INDEX "cabricode_org_secrets_team" ON "cabricode_org_secrets" ("team_id");--> statement-breakpoint
ALTER TABLE "cabricode_org_secrets" ADD CONSTRAINT "cabricode_org_secrets_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_org_secrets" ADD CONSTRAINT "cabricode_org_secrets_team_id_cabricode_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "cabricode_teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_sandbox_instances" ADD CONSTRAINT "cabricode_sandbox_instances_network" CHECK ("network_limits" in ('requested', 'enforced'));