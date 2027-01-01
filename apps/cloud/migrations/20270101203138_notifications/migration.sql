CREATE TABLE "cabricode_notification_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"device_id" text NOT NULL,
	"kind" text NOT NULL,
	"address" text UNIQUE,
	"web_keys_json" jsonb,
	"registration_json" jsonb,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_notification_devices_device" UNIQUE("user_id","device_id"),
	CONSTRAINT "cabricode_notification_devices_kind" CHECK ("kind" in ('web', 'ios', 'android'))
);
--> statement-breakpoint
CREATE TABLE "cabricode_notification_preferences" (
	"user_id" text,
	"type" text,
	"channel" text,
	"enabled" boolean NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_notification_preferences_pkey" PRIMARY KEY("user_id","type","channel")
);
--> statement-breakpoint
CREATE TABLE "cabricode_notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"type" text NOT NULL,
	"channel" text NOT NULL,
	"user_id" text,
	"device_id" uuid,
	"email" text,
	"org_id" text NOT NULL,
	"dedupe_key" text NOT NULL UNIQUE,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"path" text NOT NULL,
	"subject_json" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"next_attempt_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_notifications_channel" CHECK ("channel" in ('push', 'email')),
	CONSTRAINT "cabricode_notifications_status" CHECK ("status" in ('pending', 'delivered', 'failed', 'dropped'))
);
--> statement-breakpoint
CREATE TABLE "cabricode_vapid_keys" (
	"id" text PRIMARY KEY,
	"public_key" text NOT NULL,
	"private_key_encrypted" text NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cabricode_webhooks" ADD COLUMN "format" text DEFAULT 'json' NOT NULL;--> statement-breakpoint
CREATE INDEX "cabricode_notification_devices_session" ON "cabricode_notification_devices" ("session_id");--> statement-breakpoint
CREATE INDEX "cabricode_notifications_due" ON "cabricode_notifications" ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "cabricode_notifications_created" ON "cabricode_notifications" ("created_at");--> statement-breakpoint
ALTER TABLE "cabricode_notification_devices" ADD CONSTRAINT "cabricode_notification_devices_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_notification_devices" ADD CONSTRAINT "cabricode_notification_devices_session_id_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_notification_preferences" ADD CONSTRAINT "cabricode_notification_preferences_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_webhooks" ADD CONSTRAINT "cabricode_webhooks_format" CHECK ("format" in ('json', 'slack'));