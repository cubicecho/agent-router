import { stopOnSignals } from '@cubicecho/server-kit/http';
import { upgradeStoredAgents } from './agent-router.ts';
import { errorMessage } from './core/error-message.ts';
import { createStandaloneApp } from './standalone/app.ts';
import { readStandaloneConfig, type StandaloneConfig } from './standalone/config.ts';
import { openStandaloneDatabase } from './standalone/database.ts';
import { createStandaloneAdvertiser } from './standalone/discovery.ts';

// Boot for agent-router on its own, with the standalone host's minimal ports. A host that mounts the package (ai-router,
// later) never runs this file.

/** Every interface. A container's port mapping decides who can reach it. */
const LISTEN_HOST = '0.0.0.0';

let config: StandaloneConfig;
try {
  config = readStandaloneConfig();
} catch (error) {
  console.error(`[config] ${errorMessage(error)}`);
  process.exit(1);
}

/**
 * Stops the process when the database lock is lost.
 *
 * @param error - What happened to the lock.
 * @returns Never.
 *
 * @remarks
 * A clean stop would go on writing while another agent-router may claim the database. Exiting non-zero lets a container
 * restart and take the lock again, and that boot marks the runs this cuts off as failed.
 */
function exitOnLockLost(error: Error): never {
  console.error(`[db] ${error.message}`);
  process.exit(1);
}

const database = openStandaloneDatabase(config.databaseUrl, config.isProduction, exitOnLockLost);
console.log(`[db] ${database.location}`);
try {
  // Before anything is changed: a server too old for the migrations is refused.
  await database.prepare();
  // Before migrating: a second agent-router on the same database stops here, not racing this one.
  await database.claim();
  await database.migrate();
  await upgradeStoredAgents(database.db);
} catch (error) {
  console.error(`[db] ${errorMessage(error)}`);
  await database.close().catch(() => {});
  process.exit(1);
}

const { app, router, mcp } = await createStandaloneApp({ db: database.db, config });
// Before listening, so a retried request never finds a run that nothing is running.
const recovered = await router.runs.recover();
if (recovered > 0) {
  console.warn(`[runs] ${recovered} runs were going when agent-router stopped; they are marked failed.`);
}
router.runs.start();

const advertiser = createStandaloneAdvertiser({ isWanted: config.mdnsAdvertise, port: config.port });
const server = app.listen(config.port, LISTEN_HOST, () => {
  console.log(`[server] ready on port ${config.port}`);
  const names = [...router.snapshot.current().providers.keys()];
  if (names.length === 0) {
    console.warn('[models] No provider is set, so no agent can run. Add one with setProvider on /graphql.');
  } else {
    console.log(`[models] providers: ${names.join(', ')}`);
  }
  if (config.secretKey === null) {
    console.warn('[models] AGENT_ROUTER_SECRET_KEY is unset, so no provider key can be stored or used.');
  }
  if (config.secureLocalNet) {
    console.warn(
      '[auth] SECURE_LOCAL_NET is on: every /graphql request without a key is the admin. Apps still need one.',
    );
  } else if (config.adminToken === null) {
    console.warn(
      '[auth] Nobody can use /graphql: set AGENT_ROUTER_ADMIN_TOKEN, or SECURE_LOCAL_NET on a private network.',
    );
  }
  // After listen, so whoever finds the announcement can already reach /v1.
  void advertiser.sync();
});

stopOnSignals(server, {
  // First, so the goodbye goes out while the router still answers.
  before: () => advertiser.close(),
  // At the drain deadline: workers' channels and followed runs never end on their own.
  cutOff: () => router.endStreams(),
  after: async () => {
    await router.runs.stop();
    await mcp.close();
    await database.close();
  },
});
