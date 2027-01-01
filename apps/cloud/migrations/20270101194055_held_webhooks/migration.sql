CREATE TABLE "cabricode_held_webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"sequence" bigserial,
	"link_id" uuid NOT NULL,
	"hook_key" text NOT NULL,
	"request_encrypted" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"received_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD COLUMN "hold_webhooks_while_offline" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "cabricode_held_webhooks_link" ON "cabricode_held_webhooks" ("link_id","sequence");--> statement-breakpoint
ALTER TABLE "cabricode_held_webhooks" ADD CONSTRAINT "cabricode_held_webhooks_nkNAo62vcznF_fkey" FOREIGN KEY ("link_id") REFERENCES "cabricode_environment_links"("id") ON DELETE CASCADE;