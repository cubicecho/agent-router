CREATE TABLE "worker_providers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"worker_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_workers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"workspace_id" uuid NOT NULL,
	"worker_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_workspace_workers_position" CHECK ("position" >= 0)
);
--> statement-breakpoint
ALTER TABLE "workspaces" DROP CONSTRAINT "workspaces_worker_id_workers_id_fkey";--> statement-breakpoint
DROP INDEX "idx_workspaces_worker_id";--> statement-breakpoint
ALTER TABLE "workers" ADD COLUMN "models" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "workers" DROP COLUMN "model";--> statement-breakpoint
-- Each workspace keeps the worker it ran on, pinned: `local` where it named none.
INSERT INTO "workspace_workers" ("workspace_id", "worker_id", "position")
SELECT "workspaces"."id", COALESCE("workspaces"."worker_id", "local"."id"), 0
FROM "workspaces" LEFT JOIN "workers" AS "local" ON "local"."name" = 'local'
WHERE COALESCE("workspaces"."worker_id", "local"."id") IS NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" DROP COLUMN "worker_id";--> statement-breakpoint
CREATE UNIQUE INDEX "uq_worker_providers_worker_id_name" ON "worker_providers" ("worker_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_workspace_workers_workspace_id_worker_id" ON "workspace_workers" ("workspace_id","worker_id");--> statement-breakpoint
CREATE INDEX "idx_workspace_workers_worker_id" ON "workspace_workers" ("worker_id");--> statement-breakpoint
ALTER TABLE "worker_providers" ADD CONSTRAINT "worker_providers_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_workers" ADD CONSTRAINT "workspace_workers_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_workers" ADD CONSTRAINT "workspace_workers_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE RESTRICT;