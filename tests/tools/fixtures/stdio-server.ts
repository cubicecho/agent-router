/**
 * A small stdio MCP server, spawned as a real child by the instance tests.
 *
 * Run by `process.execPath`, which strips the types. It reports its pid, env and folder, so a test can tell one
 * child from the next and see what it was started with. `--die-at-start` makes it write to stderr and exit before
 * the handshake, and `--linger` keeps it running after its stdin closes, so only a signal stops it.
 */
import { createMcpServer, ProtocolEra } from '@cubicecho/mcp-host';
import { serveStdio } from '@cubicecho/mcp-host/stdio';
import { registerFixtureTools } from './fixture-tools.ts';

if (process.argv.includes('--die-at-start')) {
  process.stderr.write('fixture refused to start\n');
  process.exit(3);
}

/** How often the lingering fixture wakes, for nothing: the timer only keeps it alive. */
const LINGER_TICK_MS = 60_000;

if (process.argv.includes('--linger')) {
  setInterval(() => undefined, LINGER_TICK_MS);
}

serveStdio(
  createMcpServer({
    name: 'fixture',
    version: '1.0.0',
    register: (server, request) => registerFixtureTools(server, request.era === ProtocolEra.Modern),
  }),
);
