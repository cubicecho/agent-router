import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { containerHostWarning, readWorkerConfig, WorkerConfigError } from '../../worker/config.ts';

/** The work root's placeholder, as a servers file writes it. */
const ROOT_REF = `\${WORKER_ROOT}`;

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'program-config-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

/**
 * Builds a worker environment that reads well, with the root under the test's folder.
 *
 * @param [overrides] - Variables that differ.
 * @returns The environment.
 */
function env(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    AGENT_ROUTER_URL: 'http://router.lan:3000/',
    AGENT_ROUTER_WORKER_KEY: 'aiw_abc',
    WORKER_ROOT: join(folder, 'work'),
    ...overrides,
  };
}

describe('the worker config', () => {
  it('reads the environment and makes the work root', async () => {
    const config = readWorkerConfig(env({ WORKER_HOST: 'desk' }), folder);
    expect(config).toEqual({
      url: 'http://router.lan:3000',
      key: 'aiw_abc',
      root: join(folder, 'work'),
      host: 'desk',
      servers: {},
    });
    expect((await stat(config.root)).isDirectory()).toBe(true);
  });

  it('warns of a host name that is a container id, or any name inside a container', () => {
    expect(containerHostWarning('0936030bf7d0', false)).toContain('WORKER_HOST is unset');
    expect(containerHostWarning('a'.repeat(64), false)).toContain('"aaaa');
    expect(containerHostWarning('worker-box', true)).toContain('compose');
    expect(containerHostWarning('desk', false)).toBeNull();
    expect(containerHostWarning('0936030bf7d', false)).toBeNull();
  });

  it('never warns of a host WORKER_HOST names', () => {
    expect(readWorkerConfig(env({ WORKER_HOST: '0936030bf7d0' }), folder)).not.toHaveProperty('hostWarning');
  });

  it('refuses a missing router address and a key that is not a worker key', () => {
    expect(() => readWorkerConfig(env({ AGENT_ROUTER_URL: undefined }), folder)).toThrow(WorkerConfigError);
    expect(() => readWorkerConfig(env({ AGENT_ROUTER_WORKER_KEY: 'air_app' }), folder)).toThrow('starts "aiw_"');
    expect(() => readWorkerConfig(env({ AGENT_ROUTER_WORKER_KEY: undefined }), folder)).toThrow(
      'AGENT_ROUTER_WORKER_KEY',
    );
  });

  it("reads the servers file, each command's folder relative to it", async () => {
    const file = join(folder, 'worker.json');
    await writeFile(
      file,
      JSON.stringify({
        servers: {
          tools: { command: 'npx', args: ['-y', 'some-mcp'], env: { A: 'b' }, cwd: 'here' },
          remote: { url: 'http://127.0.0.1:9000/mcp', headers: { authorization: 'Bearer x' } },
        },
      }),
    );
    const config = readWorkerConfig(env({ WORKER_CONFIG: 'worker.json' }), folder);
    expect(config.servers).toEqual({
      tools: { command: 'npx', args: ['-y', 'some-mcp'], env: { A: 'b' }, cwd: join(folder, 'here') },
      remote: { url: 'http://127.0.0.1:9000/mcp', headers: { authorization: 'Bearer x' } },
    });
  });

  it("fills in the work root's placeholder in a server's args, env values, cwd and url, and nowhere else", async () => {
    const file = join(folder, 'worker.json');
    await writeFile(
      file,
      JSON.stringify({
        servers: {
          files: {
            command: `${ROOT_REF}/bin/tool`,
            args: [`--root=${ROOT_REF}`, `${ROOT_REF}/a:${ROOT_REF}/b`],
            env: { BASE: ROOT_REF, PLAIN: '$WORKER_ROOT' },
            cwd: `${ROOT_REF}/repos`,
          },
          remote: { url: `http://127.0.0.1:9000/mcp?root=${ROOT_REF}`, headers: { x: ROOT_REF } },
        },
      }),
    );
    const root = join(folder, 'work');
    const config = readWorkerConfig(env({ WORKER_CONFIG: file }), folder);
    expect(config.servers).toEqual({
      files: {
        command: `${ROOT_REF}/bin/tool`,
        args: [`--root=${root}`, `${root}/a:${root}/b`],
        env: { BASE: root, PLAIN: '$WORKER_ROOT' },
        cwd: join(root, 'repos'),
      },
      remote: { url: `http://127.0.0.1:9000/mcp?root=${root}`, headers: { x: ROOT_REF } },
    });
  });

  it('refuses a servers file that names any other placeholder, and says where', async () => {
    const file = join(folder, 'worker.json');
    const token = `\${GITHUB_TOKEN}`;
    await writeFile(file, JSON.stringify({ servers: { gh: { command: 'gh', env: { TOKEN: token } } } }));
    expect(() => readWorkerConfig(env({ WORKER_CONFIG: file, GITHUB_TOKEN: 'secret' }), folder)).toThrow(
      `servers.gh.env.TOKEN holds ${token}`,
    );
  });

  it('reads the example config the package ships, with the work root filled in', () => {
    const example = fileURLToPath(new URL('../../worker/worker-config.example.json', import.meta.url));
    const config = readWorkerConfig(env({ WORKER_CONFIG: example }), folder);
    const root = join(folder, 'work');
    expect(Object.keys(config.servers)).toEqual(['git', 'files', 'github']);
    expect(config.servers.git).toMatchObject({ env: { GIT_BASE_DIR: root } });
    expect(config.servers.files).toMatchObject({ args: ['-y', '@modelcontextprotocol/server-filesystem', root] });
  });

  it('refuses a servers file that is not JSON or has the wrong shape', async () => {
    const file = join(folder, 'worker.json');
    await writeFile(file, '{ not json');
    expect(() => readWorkerConfig(env({ WORKER_CONFIG: file }), folder)).toThrow("can't be read as JSON");
    await writeFile(file, JSON.stringify({ servers: { x: { command: '' } } }));
    expect(() => readWorkerConfig(env({ WORKER_CONFIG: file }), folder)).toThrow('servers.x');
  });
});
