import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashJoinSecret, isJoinCode, JoinStatus, joinCode } from '../../server/core/join.ts';
import { HttpStatus } from '../../server/core/wire.ts';
import { readWorkerConfig, readWorkerSetup, WorkerConfigError, type WorkerSetup } from '../../worker/config.ts';
import { JoinRefusedError, joinRouter } from '../../worker/join.ts';
import { runWorkerProgram, WorkerStopError } from '../../worker/program.ts';
import { joinSecretPath, readSavedKey, savedKeyPath, saveKey } from '../../worker/saved.ts';
import { type FakeRouter, startFakeRouter } from './fake-router.ts';

/** Fast settings, so a test never waits on a real poll, heartbeat or retry. */
const FAST = { joinPollMs: 10, eventFlushMs: 10, reconnectMinMs: 20, reconnectMaxMs: 50, stopDeadlineMs: 2_000 };
/** The key the fake router hands over. */
const KEY = 'aiw_joined-key';

let router: FakeRouter;
let root: string;
let stopping: AbortController;

beforeEach(async () => {
  router = await startFakeRouter();
  root = await mkdtemp(join(tmpdir(), 'worker-join-'));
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
 * Asks the fake router to join.
 *
 * @returns The key, or the refusal.
 */
function ask(): Promise<string> {
  return joinRouter({
    url: router.url,
    root,
    host: 'desk',
    servers: ['files'],
    pollMs: FAST.joinPollMs,
    signal: stopping.signal,
  });
}

/**
 * Builds a setup with no key of its own.
 *
 * @param isJoining - Whether it may ask to join.
 * @returns The setup.
 */
function setup(isJoining: boolean): WorkerSetup {
  return { url: router.url, key: null, join: isJoining, root, host: 'desk', servers: {} };
}

/**
 * Whether a file exists.
 *
 * @param path - The file.
 * @returns True when it does.
 */
async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

describe('the join code', () => {
  it('is eight letters read from the secret, the same on both ends, whatever its case or dash', () => {
    const hash = hashJoinSecret('a secret');
    const code = joinCode(hash);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(joinCode(hash)).toBe(code);
    expect(isJoinCode(code.toLowerCase().replace('-', ' '), hash)).toBe(true);
    expect(isJoinCode(joinCode(hashJoinSecret('another')), hash)).toBe(false);
  });
});

describe('asking to join', () => {
  it('asks with the secret hash, waits, saves the key once approved and deletes the secret', async () => {
    router.collectAnswers.push({ status: JoinStatus.Waiting }, { status: JoinStatus.Approved, key: KEY, worker: 'w' });
    expect(await ask()).toBe(KEY);
    const [joined] = router.joins;
    expect(joined).toMatchObject({ host: 'desk', servers: ['files'] });
    expect(router.collects).toHaveLength(2);
    expect(joined?.secretHash).toBe(hashJoinSecret(router.collects[0] ?? ''));
    expect(readSavedKey(root)).toBe(KEY);
    expect((await stat(savedKeyPath(root))).mode & 0o777).toBe(0o600);
    expect(await exists(joinSecretPath(root))).toBe(false);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(joinCode(joined?.secretHash ?? '')));
  });

  it('asks again with the same secret after a restart, so the code stays', async () => {
    router.collectAnswers.push(HttpStatus.InternalServerError);
    const first = ask();
    await vi.waitFor(() => expect(router.collects.length).toBeGreaterThan(1));
    stopping.abort();
    await expect(first).rejects.toThrow();
    const secret = await readFile(joinSecretPath(root), 'utf8');
    stopping = new AbortController();
    router.collectAnswers.push({ status: JoinStatus.Approved, key: KEY, worker: 'w' });
    expect(await ask()).toBe(KEY);
    expect(router.joins.map((each) => each.secretHash)).toEqual([
      hashJoinSecret(secret.trim()),
      hashJoinSecret(secret.trim()),
    ]);
  });

  it('carries on through a router that is limiting or down', async () => {
    router.collectAnswers.push(HttpStatus.TooManyRequests, HttpStatus.BadGateway);
    router.collectAnswers.push({ status: JoinStatus.Approved, key: KEY, worker: 'w' });
    expect(await ask()).toBe(KEY);
  });

  it.each([
    [JoinStatus.Rejected, 'rejected'],
    [JoinStatus.Expired, 'expired'],
    [JoinStatus.Collected, 'SOMEONE ELSE'],
  ] as const)('stops when the request is %s, deleting the secret so the next start asks anew', async (status, said) => {
    router.collectAnswers.push({ status }, { status });
    await expect(ask()).rejects.toThrow(said);
    expect(await exists(joinSecretPath(root))).toBe(false);
    await expect(ask()).rejects.toBeInstanceOf(JoinRefusedError);
    expect(router.joins[0]?.secretHash).not.toBe(router.joins[1]?.secretHash);
  });

  it('stops when the router has no request for the secret', async () => {
    router.collectAnswers.push(HttpStatus.NotFound);
    await expect(ask()).rejects.toBeInstanceOf(JoinRefusedError);
    expect(await exists(joinSecretPath(root))).toBe(false);
  });
});

describe('the worker program', () => {
  it('joins, dials in with the key it collected, and dials in with it again after a restart', async () => {
    router.collectAnswers.push({ status: JoinStatus.Approved, key: KEY, worker: 'w' });
    const running = runWorkerProgram(setup(true), { signal: stopping.signal, settings: FAST });
    await vi.waitFor(() => expect(router.hellos).toHaveLength(1));
    expect(router.heard.find((each) => each.path === '/workers/channel')?.authorization).toBe(`Bearer ${KEY}`);
    stopping.abort();
    await running;

    stopping = new AbortController();
    const again = runWorkerProgram(setup(false), { signal: stopping.signal, settings: FAST });
    await vi.waitFor(() => expect(router.hellos).toHaveLength(2));
    expect(router.joins).toHaveLength(1);
    stopping.abort();
    await again;
  });

  it('prefers AGENT_ROUTER_WORKER_KEY to a saved key', async () => {
    saveKey(root, 'aiw_saved');
    const running = runWorkerProgram({ ...setup(true), key: 'aiw_env' }, { signal: stopping.signal, settings: FAST });
    await vi.waitFor(() => expect(router.hellos).toHaveLength(1));
    expect(router.heard[0]?.authorization).toBe('Bearer aiw_env');
    stopping.abort();
    await running;
  });

  it('stops with a message when a saved key is refused and it may not join, deleting the key', async () => {
    saveKey(root, 'aiw_deleted');
    router.refusedKeys.add('aiw_deleted');
    const running = runWorkerProgram(setup(false), { signal: stopping.signal, settings: FAST });
    await expect(running).rejects.toBeInstanceOf(WorkerStopError);
    await expect(running).rejects.toThrow('AGENT_ROUTER_JOIN=1');
    expect(readSavedKey(root)).toBeNull();
  });

  it('asks to join again when a saved key is refused and it may join', async () => {
    saveKey(root, 'aiw_deleted');
    router.refusedKeys.add('aiw_deleted');
    router.collectAnswers.push({ status: JoinStatus.Approved, key: KEY, worker: 'w' });
    const running = runWorkerProgram(setup(true), { signal: stopping.signal, settings: FAST });
    await vi.waitFor(() => expect(router.hellos).toHaveLength(1));
    expect(router.joins).toHaveLength(1);
    expect(readSavedKey(root)).toBe(KEY);
    stopping.abort();
    await running;
  });
});

describe('the worker setup', () => {
  /**
   * Builds an environment with no key, the root under the test's folder.
   *
   * @param [overrides] - Variables that differ.
   * @returns The environment.
   */
  const env = (overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    AGENT_ROUTER_URL: 'http://router.lan:3000',
    WORKER_ROOT: root,
    ...overrides,
  });

  it('needs a key, a saved key, or AGENT_ROUTER_JOIN', () => {
    expect(() => readWorkerSetup(env(), root)).toThrow('AGENT_ROUTER_JOIN=1');
    expect(readWorkerSetup(env({ AGENT_ROUTER_JOIN: '1' }), root)).toMatchObject({ key: null, join: true });
    saveKey(root, 'aiw_saved');
    expect(readWorkerSetup(env(), root)).toMatchObject({ key: null, join: false });
  });

  it('gives the library the saved key when no key is set, and refuses with none', () => {
    expect(() => readWorkerConfig(env({ AGENT_ROUTER_JOIN: 'true' }), root)).toThrow(WorkerConfigError);
    saveKey(root, 'aiw_saved');
    expect(readWorkerConfig(env(), root).key).toBe('aiw_saved');
    expect(readWorkerConfig(env({ AGENT_ROUTER_WORKER_KEY: 'aiw_env' }), root).key).toBe('aiw_env');
  });
});
