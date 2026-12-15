CREATE TABLE "share_revocations" (
	"share_id" text PRIMARY KEY NOT NULL,
	"share_secret" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "playlist" ADD COLUMN "share_id" text;--> statement-breakpoint
ALTER TABLE "playlist" ADD COLUMN "share_secret" text;--> statement-breakpoint
ALTER TABLE "playlist" ADD COLUMN "share_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "playlist" ADD CONSTRAINT "playlist_share_id_unique" UNIQUE("share_id");--> statement-breakpoint
UPDATE "playlist" SET "is_public" = false;
