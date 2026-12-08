import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStandaloneApp } from '../../server/standalone/app.ts';
import { STANDALONE_MIGRATIONS } from '../../server/standalone/tables.ts';
import { closeTestDb, createTestDb, type TestDb } from '../helpers.ts';

// Introspection in production: the admin's alone, by the admin token or, on a trusted network, by presenting
// nothing. Tools such as Symphony read the schema with the admin token.

/** Building the schema over a fresh database takes a while on a loaded machine. */
const SETUP_MS = 180_000;
const ADMIN_TOKEN = 'test-admin-token';

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
  await migrate(db, STANDALONE_MIGRATIONS);
}, SETUP_MS);

afterAll(async () => {
  await closeTestDb(db);
});

/**
 * Asks a production host for its schema's query type.
 *
 * @param secureLocalNet - Whether the host is on a trusted network.
 * @param [authorization] - The Authorization header to send. Default: none.
 * @returns The GraphQL answer.
 */
async function introspect(
  secureLocalNet: boolean,
  authorization?: string,
): Promise<{ data?: unknown; errors?: { message: string }[] }> {
  const { app } = await createStandaloneApp({
    db,
    config: { secretKey: null, secureLocalNet, adminToken: ADMIN_TOKEN, isProduction: true, publicUrl: null },
    log: () => undefined,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const response = await fetch(`http://127.0.0.1:${port}/graphql`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authorization === undefined ? {} : { authorization }),
      },
      body: JSON.stringify({ query: '{ __schema { queryType { name } } }' }),
    });
    return (await response.json()) as { data?: unknown; errors?: { message: string }[] };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const ALLOWED = { __schema: { queryType: { name: 'Query' } } };

describe('introspection in production', () => {
  it(
    'is allowed with the admin token',
    async () => {
      const result = await introspect(false, `Bearer ${ADMIN_TOKEN}`);
      expect(result.errors).toBeUndefined();
      expect(result.data).toEqual(ALLOWED);
    },
    SETUP_MS,
  );

  it(
    'is refused with no credential off a trusted network',
    async () => {
      const result = await introspect(false);
      expect(result.errors?.[0]?.message).toMatch(/introspection/i);
    },
    SETUP_MS,
  );

  it(
    'is refused with a wrong token',
    async () => {
      const result = await introspect(false, 'Bearer not-the-token');
      expect(result.errors?.[0]?.message).toMatch(/introspection/i);
    },
    SETUP_MS,
  );

  it(
    'is allowed with no credential on a trusted network',
    async () => {
      const result = await introspect(true);
      expect(result.errors).toBeUndefined();
      expect(result.data).toEqual(ALLOWED);
    },
    SETUP_MS,
  );
});
