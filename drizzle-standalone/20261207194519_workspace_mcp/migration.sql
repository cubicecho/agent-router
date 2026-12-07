CREATE TABLE "standalone_workspace_mcp" (
	"workspace_id" uuid PRIMARY KEY,
	"url" text NOT NULL,
	"key_sealed" text,
	"key_set" boolean GENERATED ALWAYS AS (key_sealed is not null) STORED NOT NULL,
	"servers" text[] DEFAULT '{}'::text[] NOT NULL,
	"listed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "standalone_workspace_mcp" ADD CONSTRAINT "standalone_workspace_mcp_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;