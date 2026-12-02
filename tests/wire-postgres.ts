import { createServer, type Socket } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { portOf } from './helpers.ts';

// PGlite behind a socket, so node-postgres itself is under test: its pool, its clients, and how each takes a drop.

/** Bytes of a message's length field, which counts itself. */
const LENGTH_BYTES = 4;
/** Bytes before a message's body once a session is open: its type and its length. */
const HEADER_BYTES = 5;
/** The messages that end a request, so everything sent up to one is answered together: Query and Sync. */
const REQUEST_ENDS: readonly string[] = ['Q', 'S'];
/** The message a client closes its session with. */
const TERMINATE = 'X';
/** AuthenticationOk, then ReadyForQuery while idle. */
const SESSION_OPEN = Buffer.from([
  ...Buffer.from('R'),
  0,
  0,
  0,
  8,
  0,
  0,
  0,
  0,
  ...Buffer.from('Z'),
  0,
  0,
  0,
  5,
  ...Buffer.from('I'),
]);
/** A Query message that rolls back an open transaction. Raw, since `exec` would wait on the lock `runExclusive` holds. */
const ROLLBACK = (() => {
  const text = Buffer.from('rollback\0');
  const header = Buffer.alloc(HEADER_BYTES);
  header.write('Q');
  header.writeInt32BE(text.length + LENGTH_BYTES, 1);
  return Buffer.concat([header, text]);
})();
/** What only the connection that holds the lock ever sends. */
const LOCK_FUNCTION = 'pg_try_advisory_lock';

/** One client's connection. */
interface Session {
  socket: Socket;
  /** Whether it asked for the advisory lock. */
  isLockHolder: boolean;
}

/** A Postgres server on a local port, whose connections a test can drop. */
export interface WirePostgres {
  url: string;
  /** How many connections are open. */
  connections: () => number;
  /** Closes the connections but the lock's, as `pg_terminate_backend` does. */
  dropPool: () => void;
  /** Closes the connection that asked for the advisory lock, as `pg_terminate_backend` does. */
  dropLock: () => void;
  /** Leaves the next request that holds this text unanswered, and resolves once it has come. */
  hang: (text: string) => Promise<void>;
  close: () => Promise<void>;
}

/**
 * Builds the message Postgres sends a connection it is about to close.
 *
 * @returns A FATAL 57P01 ErrorResponse.
 */
function terminated(): Buffer {
  const fields = ['SFATAL', 'VFATAL', 'C57P01', 'Mterminating connection due to administrator command', ''];
  const body = Buffer.from(`${fields.join('\0')}\0`);
  const header = Buffer.alloc(HEADER_BYTES);
  header.write('E');
  header.writeInt32BE(body.length + LENGTH_BYTES, 1);
  return Buffer.concat([header, body]);
}

/**
 * Starts PGlite behind a socket.
 *
 * @remarks
 * Every connection shares PGlite's one session, so one connection never locks another out.
 *
 * @returns The server, listening.
 */
export async function startWirePostgres(): Promise<WirePostgres> {
  const db = await PGlite.create('memory://');
  const sessions = new Set<Session>();
  let hanging: { text: string; onRequest: () => void } | null = null;

  const answer = async (socket: Socket, request: readonly Buffer[]): Promise<void> => {
    const replies = await db.runExclusive(async () => {
      const parts: Uint8Array[] = [];
      for (const message of request) {
        parts.push(await db.execProtocolRaw(message));
      }
      return parts;
    });
    socket.write(Buffer.concat(replies));
  };

  const server = createServer((socket) => {
    const session: Session = { socket, isLockHolder: false };
    sessions.add(session);
    socket.on('close', () => sessions.delete(session));
    socket.on('error', () => {});
    let received = Buffer.alloc(0);
    let request: Buffer[] = [];
    let isOpen = false;
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      for (;;) {
        const typeBytes = isOpen ? HEADER_BYTES - LENGTH_BYTES : 0;
        const isShort = received.length < typeBytes + LENGTH_BYTES;
        const size = isShort ? Number.POSITIVE_INFINITY : typeBytes + received.readInt32BE(typeBytes);
        if (received.length < size) {
          return;
        }
        const message = received.subarray(0, size);
        received = received.subarray(size);
        if (isOpen === false) {
          isOpen = true;
          socket.write(SESSION_OPEN);
          continue;
        }
        const type = message.toString('latin1', 0, 1);
        if (type === TERMINATE) {
          socket.end();
          return;
        }
        request.push(message);
        if (REQUEST_ENDS.includes(type)) {
          const text = Buffer.concat(request).toString('latin1');
          session.isLockHolder ||= text.includes(LOCK_FUNCTION);
          if (hanging !== null && text.includes(hanging.text)) {
            hanging.onRequest();
            hanging = null;
          } else {
            void answer(socket, request);
          }
          request = [];
        }
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });

  const drop = (isDropped: (session: Session) => boolean): void => {
    for (const session of [...sessions].filter(isDropped)) {
      session.socket.end(terminated());
    }
    // Postgres rolls back what a terminated backend left open. Here it is the one session every connection shares.
    void db.runExclusive(() => db.execProtocolRaw(ROLLBACK));
  };
  return {
    url: `postgres://agents:agents@127.0.0.1:${portOf(server)}/agents`,
    connections: () => sessions.size,
    dropPool: () => drop((session) => session.isLockHolder === false),
    dropLock: () => drop((session) => session.isLockHolder),
    hang: (text) =>
      new Promise((resolve) => {
        hanging = { text, onRequest: resolve };
      }),
    close: async () => {
      for (const { socket } of sessions) {
        socket.destroy();
      }
      await new Promise((resolve) => {
        server.close(resolve);
      });
      await db.close();
    },
  };
}
