import { defineConfig } from 'drizzle-kit';
import { STANDALONE_MIGRATIONS } from './server/standalone/tables.ts';

// The standalone host's own migrations, apart from the package's (`drizzle.config.ts`): only `npm start` applies them,
// after agent-router's, so a host that mounts the package never gets its tables.
export default defineConfig({
  out: './drizzle-standalone',
  schema: './server/standalone/tables.ts',
  dialect: 'postgresql',
  dbCredentials: { url: process.env.DATABASE_URL ?? '' },
  migrations: { table: STANDALONE_MIGRATIONS.migrationsTable, schema: 'drizzle' },
});
