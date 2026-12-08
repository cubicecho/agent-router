import { z } from 'zod';

// The standalone host's environment, read once at boot. The package itself reads none of it: this is the host.

/** The port it listens on when `PORT` is unset. */
const DEFAULT_PORT = 3100;
/** The highest TCP port. */
const MAX_PORT = 65_535;

/** Short enough to guess: `AGENT_ROUTER_SECRET_KEY` derives the key the providers' keys are encrypted with. */
const MIN_SECRET_LENGTH = 16;

/** An env flag: `1` or `true` is on. */
const flagSchema = z
  .string()
  .optional()
  .transform((value) => value === '1' || value?.toLowerCase() === 'true');

const envSchema = z.object({
  DATABASE_URL: z
    .string({ error: 'DATABASE_URL is required: a postgres:// URL. `npm run db:up` starts one on 127.0.0.1:5441.' })
    .refine((value) => /^postgres(ql)?:\/\//.test(value), 'DATABASE_URL must be a postgres:// URL.'),
  PORT: z.coerce.number().int().min(1).max(MAX_PORT).default(DEFAULT_PORT),
  AGENT_ROUTER_SECRET_KEY: z
    .string()
    .min(
      MIN_SECRET_LENGTH,
      `AGENT_ROUTER_SECRET_KEY must be at least ${MIN_SECRET_LENGTH} characters, such as one from \`openssl rand -hex 32\`.`,
    )
    .optional(),
  SECURE_LOCAL_NET: flagSchema,
  AGENT_ROUTER_ADMIN_TOKEN: z.string().min(1).optional(),
  AGENT_ROUTER_PUBLIC_URL: z
    .url({
      protocol: /^https?$/,
      error: 'AGENT_ROUTER_PUBLIC_URL must be an http or https URL, such as http://agent-router.lan:3100.',
    })
    .optional(),
  MDNS_ADVERTISE: flagSchema,
  NODE_ENV: z.string().optional(),
});

/** What the standalone host runs with. */
export interface StandaloneConfig {
  databaseUrl: string;
  port: number;
  /** What the providers' keys are encrypted with. Null: no key can be stored, and a provider with one is called with none. */
  secretKey: string | null;
  /** Every `/graphql` request that presents no key is the admin. Apps still need a workspace key. */
  secureLocalNet: boolean;
  /** A Bearer token that is the admin on `/graphql`. Never logged. */
  adminToken: string | null;
  /** Whether GraphiQL is off, and introspection too unless `secureLocalNet` is on. */
  isProduction: boolean;
  /**
   * `AGENT_ROUTER_PUBLIC_URL`: where workers and apps reach this router, which need not be the address it listens on.
   * Served on `/graphql` as `publicUrl`, without a trailing slash. Null when it is unset.
   */
  publicUrl: string | null;
  /** `MDNS_ADVERTISE`: whether `/v1` is announced on the local network as an agents provider (`_llm._tcp`). */
  mdnsAdvertise: boolean;
}

/** The environment is wrong: the message says which variable, and how to fix it. */
export class StandaloneConfigError extends Error {
  /**
   * @param message - What is wrong.
   */
  constructor(message: string) {
    super(message);
    this.name = 'StandaloneConfigError';
  }
}

/**
 * Reads the standalone host's config from the environment.
 *
 * @param [env] - The environment.
 * @returns The config.
 * @throws {@link StandaloneConfigError} naming every variable that is wrong.
 */
export function readStandaloneConfig(env: NodeJS.ProcessEnv = process.env): StandaloneConfig {
  // An empty variable is an unset one, as a compose file's `FOO=` leaves it.
  const given = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value !== ''));
  const parsed = envSchema.safeParse(given);
  if (parsed.success === false) {
    throw new StandaloneConfigError(parsed.error.issues.map(({ message }) => message).join('\n'));
  }
  const values = parsed.data;
  return {
    databaseUrl: values.DATABASE_URL,
    port: values.PORT,
    secretKey: values.AGENT_ROUTER_SECRET_KEY ?? null,
    secureLocalNet: values.SECURE_LOCAL_NET,
    adminToken: values.AGENT_ROUTER_ADMIN_TOKEN ?? null,
    isProduction: values.NODE_ENV === 'production',
    publicUrl: values.AGENT_ROUTER_PUBLIC_URL?.replace(/\/+$/, '') ?? null,
    mdnsAdvertise: values.MDNS_ADVERTISE,
  };
}
