import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { holdPostgresLock, type LockSession } from '../../server/standalone/lock.ts';

/** What Postgres says to a connection it closes. */
const TERMINATED = 'terminating connection due to administrator command';

/** One Postgres server's advisory lock, shared by the sessions connected to it. */
interface FakePostgres {
  holder: FakeSession | null;
}

/** A connection to the fake server: node-postgres's `Client` as `holdPostgresLock` uses it. */
class FakeSession extends EventEmitter implements LockSession {
  isOpen = false;
  private readonly server: FakePostgres;

  /**
   * Makes a connection that is not yet open.
   *
   * @param server - The server it connects to.
   */
  constructor(server: FakePostgres) {
    super();
    this.server = server;
  }

  connect = async (): Promise<void> => {
    this.isOpen = true;
  };

  query = async (): Promise<{ rows: Record<string, unknown>[] }> => {
    const isFree = this.server.holder === null;
    if (isFree) {
      this.server.holder = this;
    }
    return { rows: [{ locked: isFree }] };
  };

  end = async (): Promise<void> => {
    this.letGo();
    this.emit('end');
  };

  /** Drops the connection as a Postgres restart would: the lock goes with it. */
  drop(): void {
    this.letGo();
    this.emit('error', new Error(TERMINATED));
    this.emit('end');
  }

  /** Ends the session's hold on the server. */
  private letGo(): void {
    this.isOpen = false;
    if (this.server.holder === this) {
      this.server.holder = null;
    }
  }
}

describe('holdPostgresLock', () => {
  const neverLost = (): void => {
    throw new Error('The lock was reported lost.');
  };

  it('takes a free lock, and lets it go on release so another process may take it', async () => {
    const server: FakePostgres = { holder: null };
    const first = new FakeSession(server);
    const release = await holdPostgresLock(first, neverLost);
    expect(server.holder).toBe(first);

    await release();
    const second = new FakeSession(server);
    await holdPostgresLock(second, neverLost);
    expect(server.holder).toBe(second);
  });

  it('refuses a second process, and closes its connection', async () => {
    const server: FakePostgres = { holder: null };
    const first = new FakeSession(server);
    await holdPostgresLock(first, neverLost);
    const second = new FakeSession(server);
    await expect(holdPostgresLock(second, neverLost)).rejects.toThrow('Another agent-router is already using');
    expect(second.isOpen).toBe(false);
    expect(server.holder).toBe(first);
  });

  it('reports the lock lost once when its connection drops, and leaves it free to take', async () => {
    const server: FakePostgres = { holder: null };
    const onLost = vi.fn<(error: Error) => void>();
    const dropped = new FakeSession(server);
    await holdPostgresLock(dropped, onLost);
    dropped.drop();
    expect(onLost).toHaveBeenCalledOnce();
    expect(onLost.mock.calls[0]?.[0].message).toContain(TERMINATED);
    await holdPostgresLock(new FakeSession(server), neverLost);
  });

  it('reports the lock lost when its connection ends without an error', async () => {
    const onLost = vi.fn<(error: Error) => void>();
    const session = new FakeSession({ holder: null });
    await holdPostgresLock(session, onLost);
    session.emit('end');
    expect(onLost).toHaveBeenCalledOnce();
  });

  it('rejects when the connection drops before the lock is held, and reports nothing lost', async () => {
    const session = new FakeSession({ holder: null });
    session.query = () => {
      session.drop();
      return Promise.reject(new Error(TERMINATED));
    };
    await expect(holdPostgresLock(session, neverLost)).rejects.toThrow(TERMINATED);
    expect(session.isOpen).toBe(false);
  });
});
