import { defineConfig } from 'drizzle-kit';
import { AGENT_ROUTER_MIGRATIONS } from './server/db/client.ts';

// This package's migrations, generated from its own tables alone, so no database is needed to write one. A host
// applies them with `AGENT_ROUTER_MIGRATIONS` (`server/db/client.ts`), beside its own. `npm run db:migrate` applies
// them to `DATABASE_URL` the same way, for CI's real Postgres.
export default defineConfig({
  out: './drizzle',
  schema: './server/db/schema.ts',
  dialect: 'postgresql',
  dbCredentials: { url: process.env.DATABASE_URL ?? '' },
  migrations: { table: AGENT_ROUTER_MIGRATIONS.migrationsTable, schema: 'drizzle' },
});
