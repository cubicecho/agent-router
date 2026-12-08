import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { errorMessage } from '../server/core/error-message.ts';
import { WORKER_KEY_PREFIX } from '../server/core/wire.ts';
import { readSavedKey, savedKeyPath } from './saved.ts';

/** Where the work root is when `WORKER_ROOT` is unset, under the worker user's home. */
const DEFAULT_ROOT_FOLDER = 'agent-router-work';
/** What a path starting with the home folder starts with. */
const HOME_PREFIX = '~/';
/** A lone `~`: the home folder itself. */
const HOME = '~';
/** A file Docker puts at the root of every container it runs. */
const DOCKER_MARKER = '/.dockerenv';
/** A container id, short or full, as a container's own host name. */
const CONTAINER_ID = /^(?:[0-9a-f]{12}|[0-9a-f]{64})$/;
/** A `${NAME}` in a server's `args`, `env` values, `cwd` or `url`. */
const PLACEHOLDER = /\$\{([^}]*)\}/g;
/** The one placeholder the servers file may use: the resolved work root. */
const ROOT_PLACEHOLDER = 'WORKER_ROOT';

/** A local server the worker starts itself: a command, run as the worker's user. */
const commandServerSchema = z.strictObject({
  command: z.string().min(1, 'A server\'s "command" cannot be empty.'),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  /** Relative to the config file's folder. */
  cwd: z.string().min(1).optional(),
});
export type CommandServerConfig = z.infer<typeof commandServerSchema>;

/** A local server the worker reaches at an address, over streamable HTTP. */
const addressServerSchema = z.strictObject({
  url: z.url('A server\'s "url" must be an absolute URL.'),
  headers: z.record(z.string(), z.string()).optional(),
});
export type AddressServerConfig = z.infer<typeof addressServerSchema>;

/** One of the servers `WORKER_CONFIG` names. */
const localServerConfigSchema = z.union([commandServerSchema, addressServerSchema]);
export type LocalServerConfig = z.infer<typeof localServerConfigSchema>;

/** The file `WORKER_CONFIG` points at. */
const workerFileSchema = z.strictObject({
  servers: z.record(z.string(), localServerConfigSchema).default({}),
});

/** An env flag: `1` or `true` is on. */
const flagSchema = z
  .string()
  .optional()
  .transform((value) => value === '1' || value?.toLowerCase() === 'true');

/** The environment the worker reads. */
const workerEnvSchema = z.object({
  AGENT_ROUTER_URL: z
    .url('AGENT_ROUTER_URL must be the router\'s address, such as "http://router.lan:3000".')
    .optional()
    .or(z.literal('')),
  AGENT_ROUTER_WORKER_KEY: z
    .string()
    .startsWith(WORKER_KEY_PREFIX, `AGENT_ROUTER_WORKER_KEY must be a worker key, which starts "${WORKER_KEY_PREFIX}".`)
    .optional()
    .or(z.literal('')),
  AGENT_ROUTER_JOIN: flagSchema,
  WORKER_ROOT: z.string().optional(),
  WORKER_CONFIG: z.string().optional(),
  WORKER_HOST: z.string().optional(),
  WORKER_MAX_CONCURRENT_RUNS: z
    .string()
    .regex(/^[1-9]\d*$/, 'WORKER_MAX_CONCURRENT_RUNS must be a whole number, 1 or more.')
    .optional()
    .or(z.literal('')),
});

/** What the worker program runs with. */
export interface WorkerConfig {
  /** The router's address, with no trailing slash. */
  url: string;
  /** The worker key it dials in with. Never logged. */
  key: string;
  /** The folder its work directories go under. Exists once the config is read. */
  root: string;
  /** The machine it says it runs on. */
  host: string;
  /**
   * Why `host` probably names no machine: `WORKER_HOST` is unset and the worker runs in a container, whose own host
   * name is its id. `startWorker` logs it. Absent when `host` is fine.
   */
  hostWarning?: string;
  /**
   * The most runs it runs at once, whatever the router's limit, from `WORKER_MAX_CONCURRENT_RUNS`. It says it in its
   * hello, so the router sends no more. Absent for no limit of its own.
   */
  maxConcurrentRuns?: number;
  /** Its own servers, by name, with `${WORKER_ROOT}` filled in and each command server's `cwd` made absolute. */
  servers: Record<string, LocalServerConfig>;
}

/**
 * What the worker program starts from: its config, with the key `AGENT_ROUTER_WORKER_KEY` sets, if any, and whether it
 * may ask to join. Its key may instead be the one it saved when it joined, or the one it joins for now.
 */
export interface WorkerSetup extends Omit<WorkerConfig, 'key' | 'url'> {
  /**
   * The router's address, with no trailing slash. Null when `AGENT_ROUTER_URL` is unset, which only a worker that may
   * ask to join may leave it: it looks for the router on the local network.
   */
  url: string | null;
  /** The key `AGENT_ROUTER_WORKER_KEY` sets, which always wins. Null when it is unset. */
  key: string | null;
  /** `AGENT_ROUTER_JOIN`: with no key of its own, ask the router to join, and collect a key once an admin approves. */
  join: boolean;
}

/** What a worker with no key is told. */
const NO_KEY =
  'AGENT_ROUTER_WORKER_KEY is required: the key shown when the worker was made in the router. ' +
  'Or set AGENT_ROUTER_JOIN=1 to ask the router to join, for an admin to approve.';

/** What a worker with no router address is told. */
const NO_URL =
  'AGENT_ROUTER_URL is required: the router\'s address, such as "http://router.lan:3000". ' +
  'Or set AGENT_ROUTER_JOIN=1 to find the router on the local network and ask to join.';

/** The worker's environment or config file is wrong: the message says which variable or file, and how to fix it. */
export class WorkerConfigError extends Error {
  /**
   * @param message - What is wrong, and what to set.
   */
  constructor(message: string) {
    super(message);
    this.name = 'WorkerConfigError';
  }
}

/**
 * Turns a leading `~` into the home folder, and a relative path into an absolute one.
 *
 * @param path - The path as written.
 * @param base - What a relative path is relative to.
 * @returns The absolute path.
 */
function absolutePath(path: string, base: string): string {
  if (path === HOME) {
    return homedir();
  }
  if (path.startsWith(HOME_PREFIX)) {
    return join(homedir(), path.slice(HOME_PREFIX.length));
  }
  return isAbsolute(path) ? path : resolve(base, path);
}

/**
 * Words a zod failure as one line per problem.
 *
 * @param error - The failure.
 * @returns The problems, each with where it is.
 */
function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const where = issue.path.join('.');
      return where === '' ? issue.message : `${where}: ${issue.message}`;
    })
    .join('\n');
}

/**
 * Fills in each `${WORKER_ROOT}` in a value from the servers file.
 *
 * @param text - The value as written.
 * @param root - The resolved work root.
 * @param where - Where the value is in the file, such as `servers.git.env.GIT_BASE_DIR`, for the error.
 * @returns The value with the work root in place of each placeholder.
 * @throws WorkerConfigError when it holds a `${...}` other than `${WORKER_ROOT}`.
 */
function fillRoot(text: string, root: string, where: string): string {
  return text.replace(PLACEHOLDER, (placeholder, name: string) => {
    if (name !== ROOT_PLACEHOLDER) {
      throw new WorkerConfigError(
        `WORKER_CONFIG's ${where} holds ${placeholder}, which the worker doesn't fill in: \${${ROOT_PLACEHOLDER}} is the only one. Write other values out.`,
      );
    }
    return root;
  });
}

/**
 * Fills in `${WORKER_ROOT}` in one server's `args`, `env` values, `cwd` and `url`, and makes its `cwd` absolute.
 *
 * @param name - The server's name, for the error.
 * @param server - The server as the file has it.
 * @param root - The resolved work root.
 * @param folder - The folder that holds the file, which a relative `cwd` is relative to.
 * @returns The server, ready to start.
 * @throws WorkerConfigError when a value holds a `${...}` other than `${WORKER_ROOT}`.
 */
function resolveServer(name: string, server: LocalServerConfig, root: string, folder: string): LocalServerConfig {
  const fill = (value: string, field: string): string => fillRoot(value, root, `servers.${name}.${field}`);
  if ('url' in server) {
    return { ...server, url: fill(server.url, 'url') };
  }
  const { args, env, cwd } = server;
  const filledEnv =
    env === undefined
      ? undefined
      : Object.fromEntries(Object.entries(env).map(([key, value]) => [key, fill(value, `env.${key}`)]));
  return {
    ...server,
    ...(args === undefined ? {} : { args: args.map((arg, index) => fill(arg, `args.${index}`)) }),
    ...(filledEnv === undefined ? {} : { env: filledEnv }),
    ...(cwd === undefined ? {} : { cwd: absolutePath(fill(cwd, 'cwd'), folder) }),
  };
}

/**
 * Reads the servers file.
 *
 * @param path - The file, absolute.
 * @param root - The resolved work root, which `${WORKER_ROOT}` becomes.
 * @returns Its servers, with `${WORKER_ROOT}` filled in and each command server's `cwd` made absolute against the
 * file's folder.
 * @throws WorkerConfigError when the file is missing, isn't JSON, doesn't match the shape, or holds a `${...}` other
 * than `${WORKER_ROOT}`.
 */
function readServersFile(path: string, root: string): Record<string, LocalServerConfig> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new WorkerConfigError(`WORKER_CONFIG names ${path}, which can't be read as JSON: ${errorMessage(error)}`);
  }
  const parsed = workerFileSchema.safeParse(raw);
  if (parsed.success === false) {
    throw new WorkerConfigError(
      `WORKER_CONFIG names ${path}, which should be { "servers": { "<name>": { "command", "args"?, "env"?, "cwd"? } | { "url", "headers"? } } }:\n${describeIssues(parsed.error)}`,
    );
  }
  const folder = dirname(path);
  return Object.fromEntries(
    Object.entries(parsed.data.servers).map(([name, server]) => [name, resolveServer(name, server, root, folder)]),
  );
}

/**
 * Says why a worker's own host name probably names no machine: inside a container it is the container's id, which
 * changes each time the container is made again.
 *
 * @param name - The host name the worker would report.
 * @param inContainer - Whether the worker runs in a container.
 * @returns The warning, or null when the name looks like a machine's.
 */
export function containerHostWarning(name: string, inContainer: boolean): string | null {
  if (inContainer === false && CONTAINER_ID.test(name) === false) {
    return null;
  }
  return (
    `WORKER_HOST is unset, so this worker tells the router it runs on "${name}", the container's own host name. ` +
    "Set WORKER_HOST to the machine's name, or give the container one (compose's hostname:)."
  );
}

/**
 * Reads what the worker program starts from: its environment, with no key needed yet, and makes its work root.
 *
 * @param env - The environment, `process.env` at boot.
 * @param cwd - What relative paths in it are relative to.
 * @returns The setup.
 * @throws WorkerConfigError naming the variable or file that is wrong, or when the worker has no key, none saved,
 * or no router address, and may not ask to join.
 */
export function readWorkerSetup(env: NodeJS.ProcessEnv, cwd: string = process.cwd()): WorkerSetup {
  const parsed = workerEnvSchema.safeParse(env);
  if (parsed.success === false) {
    throw new WorkerConfigError(describeIssues(parsed.error));
  }
  const {
    AGENT_ROUTER_URL,
    AGENT_ROUTER_WORKER_KEY,
    AGENT_ROUTER_JOIN,
    WORKER_ROOT,
    WORKER_CONFIG,
    WORKER_HOST,
    WORKER_MAX_CONCURRENT_RUNS,
  } = parsed.data;
  const url = AGENT_ROUTER_URL ? AGENT_ROUTER_URL.replace(/\/+$/, '') : null;
  if (url === null && AGENT_ROUTER_JOIN === false) {
    throw new WorkerConfigError(NO_URL);
  }
  const root = absolutePath(WORKER_ROOT || join(homedir(), DEFAULT_ROOT_FOLDER), cwd);
  try {
    mkdirSync(root, { recursive: true });
  } catch (error) {
    throw new WorkerConfigError(`WORKER_ROOT is ${root}, which can't be made: ${errorMessage(error)}`);
  }
  const servers = WORKER_CONFIG ? readServersFile(absolutePath(WORKER_CONFIG, cwd), root) : {};
  const host = WORKER_HOST || hostname();
  const hostWarning = WORKER_HOST ? null : containerHostWarning(host, existsSync(DOCKER_MARKER));
  const key = AGENT_ROUTER_WORKER_KEY || null;
  if (key === null && AGENT_ROUTER_JOIN === false && readSavedKey(root) === null) {
    throw new WorkerConfigError(NO_KEY);
  }
  return {
    url,
    key,
    join: AGENT_ROUTER_JOIN,
    root,
    host,
    servers,
    ...(hostWarning === null ? {} : { hostWarning }),
    ...(WORKER_MAX_CONCURRENT_RUNS ? { maxConcurrentRuns: Number(WORKER_MAX_CONCURRENT_RUNS) } : {}),
  };
}

/**
 * Reads the worker's config from its environment, and makes its work root. The key is `AGENT_ROUTER_WORKER_KEY`, else
 * the one the worker saved when it joined.
 *
 * @param env - The environment, `process.env` at boot.
 * @param cwd - What relative paths in it are relative to.
 * @returns The config.
 * @throws WorkerConfigError naming the variable or file that is wrong, or when there is no key or router address.
 * Joining, and finding the router on the local network, are the command's: a program on this library starts it once, or passes a key.
 */
export function readWorkerConfig(env: NodeJS.ProcessEnv, cwd: string = process.cwd()): WorkerConfig {
  const { key, join: _join, url, ...setup } = readWorkerSetup(env, cwd);
  if (url === null) {
    throw new WorkerConfigError(
      "AGENT_ROUTER_URL is required: a program on the library is given the router's address. Only the " +
        'agent-router-worker command looks for the router on the local network.',
    );
  }
  const usable = key ?? readSavedKey(setup.root);
  if (usable === null) {
    throw new WorkerConfigError(
      `${NO_KEY} A program on the library joins by running the agent-router-worker command once, which saves its key in ${savedKeyPath(setup.root)}.`,
    );
  }
  return { ...setup, url, key: usable };
}
