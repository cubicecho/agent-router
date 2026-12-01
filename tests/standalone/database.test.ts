import { Socket } from 'node:net';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { openStandaloneDatabase, type StandaloneDatabase } from '../../server/standalone/database.ts';
import { startWirePostgres, type WirePostgres } from '../wire-postgres.ts';

/** A query the server is told to leave unanswered. */
const HUNG_QUERY = 'select 4242';
/** A local port nothing listens on. */
const NOBODY = 'postgres://agents:agents@127.0.0.1:1/agents';

describe('the standalone database, when a connection drops', () => {
  let postgres: WirePostgres;
  const onLockLost = vi.fn<(error: Error) => void>();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  beforeAll(async () => {
    postgres = await startWirePostgres();
  });

  afterAll(async () => {
    await postgres.close();
    warn.mockRestore();
  });

  beforeEach(() => {
    onLockLost.mockReset();
    warn.mockClear();
  });

  /**
   * Opens and claims a database that is closed after the test.
   *
   * @returns The database.
   */
  async function claimed(): Promise<StandaloneDatabase> {
    const database = openStandaloneDatabase(postgres.url, onLockLost);
    onTestFinished(() => database.close());
    await database.claim();
    return database;
  }

  it('logs an idle pool connection that drops, and carries on', async () => {
    const database = await claimed();
    await database.waitUntilUp();
    postgres.dropPool();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(warn.mock.calls[0]).toEqual([
      '[db] an idle connection dropped: terminating connection due to administrator command',
    ]);
    await database.db.execute(sql`select 1`);
    expect(onLockLost).not.toHaveBeenCalled();
  });

  it('fails only the query in flight on a pool connection that drops', async () => {
    const database = await claimed();
    const hung = postgres.hang(HUNG_QUERY);
    const refusal = expect(database.db.execute(sql.raw(HUNG_QUERY))).rejects.toThrow(HUNG_QUERY);
    await hung;
    postgres.dropPool();
    await refusal;
    await database.db.execute(sql`select 1`);
    expect(onLockLost).not.toHaveBeenCalled();
  });

  it('fails only the transaction in flight on a pool connection that drops', async () => {
    const database = await claimed();
    const hung = postgres.hang(HUNG_QUERY);
    const refusal = expect(database.db.transaction((tx) => tx.execute(sql.raw(HUNG_QUERY)))).rejects.toThrow();
    await hung;
    postgres.dropPool();
    await refusal;
    await database.db.execute(sql`select 1`);
    expect(onLockLost).not.toHaveBeenCalled();
  });

  it('says once that the lock is lost when its own connection drops', async () => {
    const database = await claimed();
    postgres.dropLock();
    await vi.waitFor(() => expect(postgres.connections()).toBe(0));
    await vi.waitFor(() => expect(onLockLost).toHaveBeenCalled());
    await database.db.execute(sql`select 1`);
    expect(onLockLost).toHaveBeenCalledOnce();
    expect(onLockLost.mock.calls[0]?.[0].message).toBe(
      'The database lock was lost (its connection dropped: terminating connection due to administrator command), so another agent-router could now use this database. Stopping rather than go on without it; starting again takes the lock again.',
    );
  });

  it('holds the lock on a connection outside the pool, with TCP keepalive on', async () => {
    const setKeepAlive = vi.spyOn(Socket.prototype, 'setKeepAlive');
    onTestFinished(() => setKeepAlive.mockRestore());
    const database = await claimed();
    await database.waitUntilUp();
    expect(postgres.connections()).toBe(2);
    expect(setKeepAlive).toHaveBeenCalledExactlyOnceWith(true, expect.any(Number));
  });

  it('says nothing of a lock it lets go of itself', async () => {
    const database = openStandaloneDatabase(postgres.url, onLockLost);
    await database.claim();
    await database.close();
    await vi.waitFor(() => expect(postgres.connections()).toBe(0));
    expect(onLockLost).not.toHaveBeenCalled();
  });

  it('says nothing of a lock whose connection drops while it is being let go of', async () => {
    const database = openStandaloneDatabase(postgres.url, onLockLost);
    await database.claim();
    const closing = database.close();
    postgres.dropLock();
    await closing;
    expect(onLockLost).not.toHaveBeenCalled();
  });

  it('refuses to claim a Postgres that is gone, and still closes', async () => {
    const database = openStandaloneDatabase(NOBODY, onLockLost);
    await expect(database.claim()).rejects.toThrow('ECONNREFUSED');
    await database.close();
    expect(onLockLost).not.toHaveBeenCalled();
  });
});
