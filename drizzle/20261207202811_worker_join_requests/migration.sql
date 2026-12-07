CREATE TABLE "worker_join_requests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"secret_hash" text NOT NULL,
	"host" text NOT NULL,
	"address" text,
	"version" text NOT NULL,
	"servers" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"worker_id" uuid,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ck_worker_join_requests_status" CHECK ("status" in ('waiting', 'approved', 'rejected', 'collected')),
	CONSTRAINT "ck_worker_join_requests_worker" CHECK (("worker_id" is null) = ("status" in ('waiting', 'rejected')))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_worker_join_requests_secret_hash" ON "worker_join_requests" ("secret_hash");--> statement-breakpoint
CREATE INDEX "idx_worker_join_requests_worker_id" ON "worker_join_requests" ("worker_id");--> statement-breakpoint
CREATE INDEX "idx_worker_join_requests_expires_at" ON "worker_join_requests" ("expires_at");--> statement-breakpoint
ALTER TABLE "worker_join_requests" ADD CONSTRAINT "worker_join_requests_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;