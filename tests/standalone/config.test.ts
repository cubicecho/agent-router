import { describe, expect, it } from 'vitest';
import { readStandaloneConfig, StandaloneConfigError } from '../../server/standalone/config.ts';

/** The least environment the standalone host starts with. */
const BASE_ENV = { DATABASE_URL: 'postgres://agent:agent@127.0.0.1:5441/agent' };

describe('the standalone host config', () => {
  it('reads AGENT_ROUTER_PUBLIC_URL without its trailing slash, and null when it is unset or empty', () => {
    expect(readStandaloneConfig({ ...BASE_ENV, AGENT_ROUTER_PUBLIC_URL: 'https://agents.lan:3100/' }).publicUrl).toBe(
      'https://agents.lan:3100',
    );
    expect(readStandaloneConfig(BASE_ENV).publicUrl).toBeNull();
    expect(readStandaloneConfig({ ...BASE_ENV, AGENT_ROUTER_PUBLIC_URL: '' }).publicUrl).toBeNull();
  });

  it('refuses an AGENT_ROUTER_PUBLIC_URL that is not an http or https URL', () => {
    for (const value of ['agents.lan:3100', 'ftp://agents.lan']) {
      expect(() => readStandaloneConfig({ ...BASE_ENV, AGENT_ROUTER_PUBLIC_URL: value })).toThrow(
        StandaloneConfigError,
      );
    }
  });

  it('announces on the LAN only when MDNS_ADVERTISE is 1 or true', () => {
    expect(readStandaloneConfig(BASE_ENV).mdnsAdvertise).toBe(false);
    expect(readStandaloneConfig({ ...BASE_ENV, MDNS_ADVERTISE: '' }).mdnsAdvertise).toBe(false);
    expect(readStandaloneConfig({ ...BASE_ENV, MDNS_ADVERTISE: '0' }).mdnsAdvertise).toBe(false);
    expect(readStandaloneConfig({ ...BASE_ENV, MDNS_ADVERTISE: '1' }).mdnsAdvertise).toBe(true);
    expect(readStandaloneConfig({ ...BASE_ENV, MDNS_ADVERTISE: 'true' }).mdnsAdvertise).toBe(true);
  });
});
