ALTER TABLE "listening_events" ADD COLUMN "play_source" text;--> statement-breakpoint
ALTER TABLE "songs" ADD COLUMN "source_duration" integer;--> statement-breakpoint
ALTER TABLE "songs" ADD COLUMN "match_source" text;--> statement-breakpoint
ALTER TABLE "songs" ADD COLUMN "updated_at" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "songs" SET "updated_at" = "created_at";--> statement-breakpoint
CREATE INDEX "songs_external_id_idx" ON "songs" USING btree ("external_id");--> statement-breakpoint
CREATE INDEX "songs_track_key_idx" ON "songs" USING btree ("track_key");--> statement-breakpoint
CREATE INDEX "songs_normalized_track_name_idx" ON "songs" USING btree ("normalized_track_name");--> statement-breakpoint
ALTER TABLE "songs" DROP COLUMN "is_verified";