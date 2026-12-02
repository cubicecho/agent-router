CREATE TABLE "standalone_providers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"name" text NOT NULL,
	"base_url" text NOT NULL,
	"api_key_sealed" text,
	"api_key_set" boolean GENERATED ALWAYS AS (api_key_sealed is not null) STORED NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_standalone_providers_name" ON "standalone_providers" ("name");