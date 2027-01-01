CREATE TABLE "cabricode_password_resets" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "cabricode_password_resets_user" ON "cabricode_password_resets" ("user_id");--> statement-breakpoint
CREATE INDEX "cabricode_password_resets_expires" ON "cabricode_password_resets" ("expires_at");--> statement-breakpoint
ALTER TABLE "cabricode_password_resets" ADD CONSTRAINT "cabricode_password_resets_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;