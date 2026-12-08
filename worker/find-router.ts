import { type DecodedTxt, findServices, readTxtFlag, TXT_TLS_KEY, toFoundHost } from '@cubicecho/discovery-core/mdns';
import { MS_PER_SECOND } from '../server/core/wire.ts';
import { ROUTER_SERVICE_TYPE, ROUTER_TXT } from '../server/runner/protocol.ts';

/** A router that announced itself on the local network. */
export interface FoundRouter {
  /** Its instance name, such as `agent-router on nas`. */
  name: string;
  /** Its address, such as `http://192.168.1.5:3100`, with no trailing slash. */
  url: string;
  /** Its release, as its announcement gives it. Null when it gives none. */
  version: string | null;
}

/**
 * Listens on the local network for routers, then lists every one that answered.
 *
 * @param searchMs - How long to listen.
 * @returns The routers, one per announcement.
 */
export type RouterSearch = (searchMs: number) => Promise<FoundRouter[]>;

/** A worker could not settle on one router on the local network: the message says why, and what to set. */
export class RouterSearchError extends Error {
  /**
   * @param message - Why, and what to set.
   */
  constructor(message: string) {
    super(message);
    this.name = 'RouterSearchError';
  }
}

/**
 * Reads the router's release from its TXT record.
 *
 * @param txt - The record, untrusted.
 * @returns The release, or null when the record gives none as text.
 */
function readRelease(txt: DecodedTxt | undefined): string | null {
  const release = txt?.[ROUTER_TXT.versionKey];
  return typeof release === 'string' && release !== '' ? release : null;
}

/**
 * Browses the local network for `_agent-router._tcp` over mDNS.
 *
 * @param searchMs - How long to listen.
 * @returns The routers that answered.
 */
export async function searchLocalNetwork(searchMs: number): Promise<FoundRouter[]> {
  const hosts = await findServices(
    {
      type: ROUTER_SERVICE_TYPE,
      toHost: (service) =>
        toFoundHost(service, (txt) => ({ tls: readTxtFlag(txt, TXT_TLS_KEY), version: readRelease(txt) })),
    },
    { browseMs: searchMs },
  );
  return hosts.map(({ name, origin, txt }) => ({ name, url: origin, version: txt.version }));
}

/**
 * Finds the one router on the local network, for a worker with no `AGENT_ROUTER_URL`.
 *
 * @param search - How to look.
 * @param searchMs - How long to listen.
 * @returns The router's address.
 * @throws {@link RouterSearchError} when no router answered, or more than one did: the worker never guesses which.
 */
export async function findRouter(search: RouterSearch, searchMs: number): Promise<string> {
  const seconds = searchMs / MS_PER_SECOND;
  console.log(`[worker] AGENT_ROUTER_URL is unset: looking for a router on the local network for ${seconds} s`);
  const found = await search(searchMs);
  const [only] = found;
  if (only === undefined) {
    throw new RouterSearchError(
      `No router answered on the local network (_agent-router._tcp) in ${seconds} s. Check that the router runs with ` +
        'MDNS_ADVERTISE=1 and that multicast reaches this machine (in Docker, network_mode: host on both), or set ' +
        'AGENT_ROUTER_URL to its address.',
    );
  }
  if (found.length > 1) {
    for (const router of found) {
      console.warn(
        `[worker] found ${router.name} at ${router.url}${router.version === null ? '' : ` (${router.version})`}`,
      );
    }
    throw new RouterSearchError(
      `${found.length} routers answered on the local network: set AGENT_ROUTER_URL to the one to join.`,
    );
  }
  console.log(`[worker] found ${only.name} at ${only.url}`);
  return only.url;
}
