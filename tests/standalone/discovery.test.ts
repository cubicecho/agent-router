import type { Announcement } from '@cubicecho/server-kit/discovery';
import type { Logger } from '@cubicecho/server-kit/log';
import { describe, expect, it } from 'vitest';
import { createStandaloneAdvertiser } from '../../server/standalone/discovery.ts';

/** A logger that keeps nothing. */
const QUIET: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** What a recording announcer was asked to start. */
interface Started {
  type: string;
  announcement: Announcement;
}

/**
 * Announcers that record what they are asked to announce, and how many announcements are still up. No multicast.
 *
 * @returns The announcers, and what they recorded.
 */
function recordingAnnouncers() {
  const started: Started[] = [];
  let running = 0;
  const announcer = (type: string) => async (announcement: Announcement) => {
    started.push({ type, announcement });
    running += 1;
    return {
      stop: async () => {
        running -= 1;
      },
    };
  };
  return {
    announce: { graphql: announcer('graphql'), mcp: announcer('mcp'), provider: announcer('provider') },
    started,
    running: () => running,
  };
}

describe('the standalone host on the LAN', () => {
  it('announces /v1 alone, as an agents provider that needs Authorization, under agent-router on its host', async () => {
    const { announce, started, running } = recordingAnnouncers();
    const advertiser = createStandaloneAdvertiser({ isWanted: true, port: 3100, host: 'nas', log: QUIET, announce });
    await advertiser.sync();
    expect(started).toEqual([
      {
        type: 'provider',
        announcement: expect.objectContaining({
          name: 'agent-router on nas',
          port: 3100,
          path: '/v1',
          kind: 'agents',
          requiredHeaders: ['Authorization'],
        }),
      },
    ]);
    await advertiser.close();
    expect(running()).toBe(0);
  });

  it('announces nothing while MDNS_ADVERTISE is off', async () => {
    const { announce, started } = recordingAnnouncers();
    const advertiser = createStandaloneAdvertiser({ isWanted: false, port: 3100, host: 'nas', log: QUIET, announce });
    await advertiser.sync();
    expect(started).toEqual([]);
    await advertiser.close();
  });
});
