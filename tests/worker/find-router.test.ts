import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JoinStatus } from '../../server/core/join.ts';
import { readWorkerConfig, readWorkerSetup, WorkerConfigError, type WorkerSetup } from '../../worker/config.ts';
import { type FoundRouter, findRouter, type RouterSearch, RouterSearchError } from '../../worker/find-router.ts';
import { runWorkerProgram } from '../../worker/program.ts';
import { type FakeRouter, startFakeRouter } from './fake-router.ts';

/** Fast settings, so a test never waits on a real poll, heartbeat or retry. */
const FAST = { joinPollMs: 10, eventFlushMs: 10, reconnectMinMs: 20, reconnectMaxMs: 50, stopDeadlineMs: 2_000 };
/** How long the fake searches say they listened. */
const SEARCH_MS = 1_000;
/** The key the fake router hands over. */
const KEY = 'aiw_found-key';

let router: FakeRouter;
let root: string;
let stopping: AbortController;

beforeEach(async () => {
  router = await startFakeRouter();
  root = await mkdtemp(join(tmpdir(), 'worker-find-'));
  stopping = new AbortController();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  stopping.abort();
  vi.restoreAllMocks();
  await router.close();
  await rm(root, { recursive: true, force: true });
});

/**
 * A search that answers with the routers given, and records how long it was asked to listen. No multicast.
 *
 * @param found - The routers it finds.
 * @returns The search, and the times it was asked to listen.
 */
function fakeSearch(found: FoundRouter[]): { search: RouterSearch; asked: number[] } {
  const asked: number[] = [];
  return {
    search: async (searchMs) => {
      asked.push(searchMs);
      return found;
    },
    asked,
  };
}

describe('finding the router on the local network', () => {
  it('uses the one router that answered', async () => {
    const { search, asked } = fakeSearch([
      { name: 'agent-router on nas', url: 'http://10.0.0.5:3100', version: '1.0.0' },
    ]);
    expect(await findRouter(search, SEARCH_MS)).toBe('http://10.0.0.5:3100');
    expect(asked).toEqual([SEARCH_MS]);
  });

  it('stops, saying what to check, when no router answered', async () => {
    const { search } = fakeSearch([]);
    const finding = findRouter(search, SEARCH_MS);
    await expect(finding).rejects.toBeInstanceOf(RouterSearchError);
    await expect(finding).rejects.toThrow(/MDNS_ADVERTISE=1.*AGENT_ROUTER_URL/s);
  });

  it('logs each router and asks for AGENT_ROUTER_URL when more than one answered', async () => {
    const { search } = fakeSearch([
      { name: 'agent-router on nas', url: 'http://10.0.0.5:3100', version: '1.0.0' },
      { name: 'agent-router on desk', url: 'http://10.0.0.6:3100', version: null },
    ]);
    await expect(findRouter(search, SEARCH_MS)).rejects.toThrow('set AGENT_ROUTER_URL');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('agent-router on nas at http://10.0.0.5:3100'));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('agent-router on desk at http://10.0.0.6:3100'));
  });
});

describe('a worker with no router address', () => {
  /**
   * Builds an environment with no router address and no key, the root under the test's folder.
   *
   * @param [overrides] - Variables that differ.
   * @returns The environment.
   */
  const env = (overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ WORKER_ROOT: root, ...overrides });

  it('may leave AGENT_ROUTER_URL unset only while it may ask to join', () => {
    expect(() => readWorkerSetup(env({ AGENT_ROUTER_WORKER_KEY: 'aiw_abc' }), root)).toThrow(WorkerConfigError);
    expect(() => readWorkerSetup(env({ AGENT_ROUTER_URL: '', AGENT_ROUTER_WORKER_KEY: 'aiw_abc' }), root)).toThrow(
      'AGENT_ROUTER_URL is required',
    );
    expect(readWorkerSetup(env({ AGENT_ROUTER_JOIN: '1' }), root)).toMatchObject({ url: null, join: true });
  });

  it('is refused by the library, which never looks on the local network', () => {
    expect(() => readWorkerConfig(env({ AGENT_ROUTER_JOIN: '1', AGENT_ROUTER_WORKER_KEY: 'aiw_abc' }), root)).toThrow(
      'AGENT_ROUTER_URL is required',
    );
  });

  it('finds the router, joins it and dials in', async () => {
    router.collectAnswers.push({ status: JoinStatus.Approved, key: KEY, worker: 'w' });
    const { search, asked } = fakeSearch([{ name: 'agent-router on nas', url: router.url, version: '1.0.0' }]);
    const setup: WorkerSetup = { url: null, key: null, join: true, root, host: 'desk', servers: {} };
    const running = runWorkerProgram(setup, {
      signal: stopping.signal,
      settings: { ...FAST, routerSearchMs: SEARCH_MS },
      searchRouters: search,
    });
    await vi.waitFor(() => expect(router.hellos).toHaveLength(1));
    expect(asked).toEqual([SEARCH_MS]);
    expect(router.joins).toHaveLength(1);
    stopping.abort();
    await running;
  });

  it('stops without asking to join when it finds no router', async () => {
    const { search } = fakeSearch([]);
    const setup: WorkerSetup = { url: null, key: null, join: true, root, host: 'desk', servers: {} };
    await expect(runWorkerProgram(setup, { signal: stopping.signal, searchRouters: search })).rejects.toBeInstanceOf(
      RouterSearchError,
    );
    expect(router.joins).toEqual([]);
  });
});
