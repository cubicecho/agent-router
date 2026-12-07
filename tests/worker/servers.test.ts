import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpHttpHandler, createMcpServer, ProtocolEra } from '@cubicecho/mcp-host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_ENV_ALLOWLIST, type LocalServers, startLocalServers } from '../../worker/servers.ts';
import { registerFixtureTools } from '../tools/fixtures/fixture-tools.ts';

/** The stdio fixture the tools tests use: its `env` tool reports what it was started with. */
const FIXTURE = fileURLToPath(new URL('../tools/fixtures/stdio-server.ts', import.meta.url));
/** A call's signal that never fires before the test's own timeout. */
const LONG = 10_000;

let root: string;
let servers: LocalServers | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'program-servers-'));
});

afterEach(async () => {
  await servers?.close();
  servers = undefined;
  await rm(root, { recursive: true, force: true });
});

describe('the local servers', () => {
  it('give a command server only the allowlist and its own env', async () => {
    const baseEnv = {
      PATH: process.env.PATH,
      HOME: '/home/worker',
      LANG: 'C.UTF-8',
      LOGNAME: 'worker',
      SHELL: '/bin/sh',
      AGENT_ROUTER_WORKER_KEY: 'aiw_secret',
      SOME_TOKEN: 'leak',
    };
    servers = await startLocalServers({
      root,
      baseEnv,
      onChange: () => undefined,
      servers: { fixture: { command: process.execPath, args: [FIXTURE], env: { FIXTURE_GREETING: 'hello' } } },
    });
    const env: Record<string, string> = JSON.parse(
      await servers.callTool('fixture', 'env', {}, AbortSignal.timeout(LONG)),
    );
    const allowed = new Set([...LOCAL_ENV_ALLOWLIST, 'FIXTURE_GREETING']);
    expect(Object.keys(env).filter((name) => allowed.has(name) === false)).toEqual([]);
    expect(env).toMatchObject({ HOME: '/home/worker', LANG: 'C.UTF-8', FIXTURE_GREETING: 'hello' });
  });

  it('leave out a server that fails to start, and one whose name breaks the rule', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let logged: string[] = [];
    try {
      servers = await startLocalServers({
        root,
        onChange: () => undefined,
        servers: {
          broken: { command: process.execPath, args: [FIXTURE, '--die-at-start'] },
          'Bad Name': { command: process.execPath, args: [FIXTURE] },
          workdir: { command: process.execPath, args: [FIXTURE] },
          fixture: { command: process.execPath, args: [FIXTURE] },
        },
      });
      logged = errors.mock.calls.map(([line]) => String(line));
    } finally {
      errors.mockRestore();
    }
    expect(servers.listing().map(({ name }) => name)).toEqual(['workdir', 'fixture']);
    expect(logged.some((line) => line.includes('"broken"'))).toBe(true);
    expect(logged.some((line) => line.includes('"Bad Name"'))).toBe(true);
    expect(logged.some((line) => line.includes('"workdir"'))).toBe(true);
  });

  it("answer a tool's text, and throw its failure", async () => {
    servers = await startLocalServers({
      root,
      onChange: () => undefined,
      servers: { fixture: { command: process.execPath, args: [FIXTURE] } },
    });
    await expect(servers.callTool('fixture', 'echo', { text: 'hi' }, AbortSignal.timeout(LONG))).resolves.toBe('hi');
    await expect(servers.callTool('fixture', 'fail', {}, AbortSignal.timeout(LONG))).rejects.toThrow('it went wrong');
    await expect(servers.callTool('nowhere', 'echo', {}, AbortSignal.timeout(LONG))).rejects.toThrow(
      'no local server named "nowhere"',
    );
  });

  describe("a server's question during a call", () => {
    beforeEach(async () => {
      servers = await startLocalServers({
        root,
        onChange: () => undefined,
        servers: { fixture: { command: process.execPath, args: [FIXTURE] } },
      });
    });

    it('goes to the call, and its answer back to the tool', async () => {
      const asked: string[] = [];
      const said = await servers?.callTool('fixture', 'ask', {}, AbortSignal.timeout(LONG), async (params) => {
        asked.push(params.message);
        return { action: 'accept', content: { code: '42' } };
      });
      expect(asked).toEqual(['What is the code?']);
      expect(said).toBe('got 42');
    });

    it('is declined for a call that has no one to ask', async () => {
      await expect(servers?.callTool('fixture', 'ask', {}, AbortSignal.timeout(LONG))).resolves.toBe('decline');
    });

    it('is declined while two calls are in flight, since MCP does not say which asked', async () => {
      const onElicit = vi.fn(async () => ({ action: 'accept' as const, content: { code: '42' } }));
      const [asking, sleeping] = await Promise.all([
        servers?.callTool('fixture', 'ask', {}, AbortSignal.timeout(LONG), onElicit),
        servers?.callTool('fixture', 'sleep', { ms: 500 }, AbortSignal.timeout(LONG), onElicit),
      ]);
      expect(asking).toBe('decline');
      expect(sleeping).toBe('slept');
      expect(onElicit).not.toHaveBeenCalled();
    });

    it('goes to the call from a 2026-07-28 server, which asks in its input_required answer', async () => {
      const eras: ProtocolEra[] = [];
      const handler = createMcpHttpHandler(
        createMcpServer({
          name: 'fixture',
          version: '1.0.0',
          register: (server, request) => {
            eras.push(request.era);
            registerFixtureTools(server, request.era === ProtocolEra.Modern);
          },
        }),
      );
      const http: Server = createServer((req, res) => void handler(req, res));
      await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
      try {
        const { port } = http.address() as AddressInfo;
        await servers?.close();
        servers = await startLocalServers({
          root,
          onChange: () => undefined,
          servers: { fixture: { url: `http://127.0.0.1:${port}/mcp` } },
        });
        const asked: string[] = [];
        const said = await servers.callTool('fixture', 'ask', {}, AbortSignal.timeout(LONG), async (params) => {
          asked.push(params.message);
          return { action: 'accept', content: { code: '42' } };
        });
        expect(asked).toEqual(['What is the code?']);
        expect(said).toBe('got 42');
        expect(eras).toContain(ProtocolEra.Modern);
        expect(eras).not.toContain(ProtocolEra.Legacy);
      } finally {
        await servers?.close();
        servers = undefined;
        await handler.close();
        await new Promise((resolve) => http.close(resolve));
      }
    });

    it("stops the call's time limit while the question waits", async () => {
      await servers?.close();
      const limitMs = 300;
      servers = await startLocalServers(
        { root, onChange: () => undefined, servers: { fixture: { command: process.execPath, args: [FIXTURE] } } },
        { localToolTimeoutMs: limitMs },
      );
      const slowAnswer = async () => {
        await new Promise((resolve) => setTimeout(resolve, limitMs * 2));
        return { action: 'accept' as const, content: { code: 'late' } };
      };
      await expect(servers.callTool('fixture', 'ask', {}, AbortSignal.timeout(LONG), slowAnswer)).resolves.toBe(
        'got late',
      );
      await expect(
        servers.callTool('fixture', 'sleep', { ms: limitMs * 2 }, AbortSignal.timeout(LONG)),
      ).rejects.toThrow(`took longer than ${limitMs} ms`);
    });
  });
});
