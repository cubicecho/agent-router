import {
  type Advertisement,
  type Advertiser,
  type AdvertiserOptions,
  advertiseService,
  createAdvertiser,
  type ServiceAnnouncement,
} from '@cubicecho/discovery-core/mdns';
import { createLanAdvertiser, discoveryNames, type LanAdvertiserDeps } from '@cubicecho/server-kit/discovery';
import type { LogFields, Logger } from '@cubicecho/server-kit/log';
import { version } from '../core/config.ts';
import { ROUTER_SERVICE_TYPE, ROUTER_TXT } from '../runner/protocol.ts';
import { AGENTS_API_PATH } from './app.ts';

// Announcing the standalone host on the local network. A host that mounts the package decides for itself.

/** What the standalone host is called on the network. */
const APP_NAME = 'agent-router';

/** The header a caller of `/v1` sends its workspace key in. Its name only: the announcement is public. */
const KEY_HEADER = 'Authorization';

/**
 * The discovery lines, on the console under the boot's `[discovery]` tag. Each message already names its service, so
 * of the fields only the error is written.
 */
const DISCOVERY_LOG: Logger = {
  info: (message) => console.info(`[discovery] ${message}`),
  warn: (message, fields) => console.warn(`[discovery] ${message}`, ...withError(fields)),
  error: (message, fields) => console.error(`[discovery] ${message}`, ...withError(fields)),
};

/**
 * What a console line carries after its message.
 *
 * @param [fields] - The line's fields.
 * @returns The error, when there is one, or nothing.
 */
function withError(fields: LogFields | undefined): unknown[] {
  return fields?.error === undefined ? [] : [fields.error];
}

/** What the standalone host's advertiser is built from. */
export interface StandaloneAdvertiserDeps {
  /** `MDNS_ADVERTISE`. */
  isWanted: boolean;
  /** The port the host listens on. */
  port: number;
  /** The machine's hostname, which goes into the instance name. `os.hostname()` when left out. */
  host?: string;
  /** Where its lines go. The console, under `[discovery]`, when left out. */
  log?: Logger;
  /** Replaces how the kit's service types are announced. For tests, which send no multicast. */
  announce?: LanAdvertiserDeps['announce'];
  /** Replaces how `_agent-router._tcp` is announced. For tests, which send no multicast. */
  announceRouter?: (announcement: ServiceAnnouncement) => Promise<Advertisement>;
}

/**
 * The standalone host's advertiser, under `agent-router on <host>`: `/v1` as an `_llm._tcp` provider whose model ids
 * are agents, needing `Authorization`, and the router itself as `_agent-router._tcp`, for a joining worker to find. Its
 * TXT holds the layout's version and the router's release, nothing more. No `_graphql._tcp`: `/graphql` is the admin's.
 *
 * @param deps - The switch, the port, and optionally the hostname, log and announcers.
 * @returns The advertiser: `sync()` after listening, `close()` first on shutdown. Nothing is announced before `sync()`.
 */
export function createStandaloneAdvertiser(deps: StandaloneAdvertiserDeps): Advertiser {
  const { isWanted, port, host, log = DISCOVERY_LOG, announce, announceRouter = advertiseService } = deps;
  const names = discoveryNames({ app: APP_NAME, title: APP_NAME, ...(host === undefined ? {} : { host }) });
  // Closed is for good, as the kit's advertiser is: a sync racing the shutdown announces nothing.
  let isClosed = false;
  const router = createAdvertiser<AdvertiserOptions>({
    isWanted: () => isWanted && !isClosed,
    options: () => ({ name: names.instance, port }),
    log: (message) => log.info(`Agent router: ${message}`),
    start: ({ name, port: listening, onError }) =>
      announceRouter({
        type: ROUTER_SERVICE_TYPE,
        name,
        port: listening,
        txt: { [ROUTER_TXT.layoutKey]: ROUTER_TXT.layout, [ROUTER_TXT.versionKey]: version() },
        ...(onError === undefined ? {} : { onError }),
      }),
  });
  const lan = createLanAdvertiser({
    isWanted: () => isWanted,
    options: () => ({
      name: names.instance,
      port,
      graphqlPath: null,
      provider: { path: AGENTS_API_PATH, kind: 'agents', requiredHeaders: [KEY_HEADER] },
    }),
    log,
    ...(announce === undefined ? {} : { announce }),
  });
  return {
    sync: async () => {
      await Promise.all([lan.sync(), router.sync()]);
    },
    close: async () => {
      isClosed = true;
      await Promise.all([lan.close(), router.close()]);
    },
  };
}
