import type { ServiceAnnouncement } from '@cubicecho/discovery-core/mdns';
import type { Announcement } from '@cubicecho/server-kit/discovery';
import type { Logger } from '@cubicecho/server-kit/log';
import { describe, expect, it } from 'vitest';
import { version } from '../../server/core/config.ts';
import { createStandaloneAdvertiser } from '../../server/standalone/discovery.ts';

/** A logger that keeps nothing. */
const QUIET: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** What a recording announcer was asked to start. */
interface Started {
  type: string;
  announcement: Announcement | ServiceAnnouncement;
}

/**
 * Announcers that record what they are asked to announce, and how many announcements are still up. No multicast.
 *
 * @returns The announcers, and what they recorded.
 */
function recordingAnnouncers() {
  const started: Started[] = [];
  let running = 0;
  const announcer =
    (type: string) =>
    async (announcement: Announcement | ServiceAnnouncement): Promise<{ stop: () => Promise<void> }> => {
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
    announceRouter: announcer('agent-router'),
    started,
    running: () => running,
  };
}

describe('the standalone host on the LAN', () => {
  it('announces /v1 as an agents provider that needs Authorization, and itself, under agent-router on its host', async () => {
    const { announce, announceRouter, started, running } = recordingAnnouncers();
    const advertiser = createStandaloneAdvertiser({
      isWanted: true,
      port: 3100,
      host: 'nas',
      log: QUIET,
      announce,
      announceRouter,
    });
    await advertiser.sync();
    expect(started).toHaveLength(2);
    expect(started).toContainEqual({
      type: 'provider',
      announcement: expect.objectContaining({
        name: 'agent-router on nas',
        port: 3100,
        path: '/v1',
        kind: 'agents',
        requiredHeaders: ['Authorization'],
      }),
    });
    expect(started).toContainEqual({
      type: 'agent-router',
      announcement: expect.objectContaining({
        type: 'agent-router',
        name: 'agent-router on nas',
        port: 3100,
        txt: { txtvers: '1', v: version() },
      }),
    });
    await advertiser.close();
    expect(running()).toBe(0);
  });

  it('announces nothing while MDNS_ADVERTISE is off', async () => {
    const { announce, announceRouter, started } = recordingAnnouncers();
    const advertiser = createStandaloneAdvertiser({
      isWanted: false,
      port: 3100,
      host: 'nas',
      log: QUIET,
      announce,
      announceRouter,
    });
    await advertiser.sync();
    expect(started).toEqual([]);
    await advertiser.close();
  });

  it('announces nothing again once closed', async () => {
    const { announce, announceRouter, started } = recordingAnnouncers();
    const advertiser = createStandaloneAdvertiser({
      isWanted: true,
      port: 3100,
      host: 'nas',
      log: QUIET,
      announce,
      announceRouter,
    });
    await advertiser.close();
    await advertiser.sync();
    expect(started).toEqual([]);
  });
});
