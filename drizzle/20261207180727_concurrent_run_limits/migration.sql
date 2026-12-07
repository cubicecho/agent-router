ALTER TABLE "workers" ADD COLUMN "max_concurrent_runs" integer;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "max_concurrent_runs" integer;--> statement-breakpoint
ALTER TABLE "workers" ADD CONSTRAINT "ck_workers_max_concurrent_runs" CHECK ("max_concurrent_runs" >= 1);--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "ck_workspaces_max_concurrent_runs" CHECK ("max_concurrent_runs" >= 1);