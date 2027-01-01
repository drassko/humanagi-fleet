import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createLogger } from "@humanagi/shared";
import { loadConfig } from "./config.js";
import { PgLiveBus } from "./db/live-pg.js";
import { API_LIVE_CHANNELS } from "./live/channels.js";
import { createDb } from "./db/index.js";
import { startAnchorRunner, type AnchorRunner } from "./audit/anchor-runner.js";
import { startSweeper, type Sweeper } from "./auth/sweeper.js";
import { createBrokerClient } from "./provision/broker-client.js";
import { startRepair, type RepairTimer } from "./users/repair.js";
import { buildServer } from "./server.js";
import { loadRobotSigner } from "./robots/signer.js";
import { loadSigningKey } from "./signing/key.js";

export const SERVICE_NAME = "api";
const PORT = 8443;
// Inside Compose's stop_grace_period of 15 s: the anchor runner gets 5 s of it.
const SHUTDOWN_TIMEOUT_MS = 14_000;

/** Starts the API: HTTPS on api:8443 inside the Docker network (not published). */
export async function main(): Promise<void> {
  const logger = createLogger(SERVICE_NAME);
  const config = loadConfig(process.env);
  logger.level = config.logLevel;
  const db = createDb(config.db, {
    onIdleError: (err) => logger.warn({ err }, "idle database connection failed"),
    onAfterCommitError: (err) => logger.error({ err }, "after-commit work failed"),
    lockConnections: config.users.lockConnections,
  });
  const broker = createBrokerClient({
    url: config.users.brokerUrl,
    ...config.users.brokerTls,
    timeoutMs: config.users.brokerTimeoutMs,
  });
  // Live events (F-09): LISTEN/NOTIFY on dedicated connections as humanagi_api.
  // Every channel (F-14a): positions go only to the sockets that ask for them (live/hub.ts).
  const liveBus = new PgLiveBus(config.db, {
    channels: API_LIVE_CHANNELS,
    onWarning: (message, err) => logger.warn({ err, event: "live.bus" }, message),
  });
  await liveBus.start();
  // Robot enrollment (F-07): a missing or mismatched robot CA is logged once;
  // enrollment and token issue then answer 503, the rest of api runs.
  const signer = await loadRobotSigner(config.robots.caDir);
  if ("missing" in signer) {
    logger.warn(
      { event: "robots.signer_missing", reason: signer.missing },
      "robot enrollment unavailable",
    );
  } else {
    logger.info(
      { event: "robots.signer_loaded", not_after: signer.notAfter.toISOString() },
      "robot CA loaded",
    );
  }
  // Mission dispatch (F-18a): a missing signing key is logged once; dispatch then
  // answers 503, the rest of api runs.
  const signingKey = await loadSigningKey(config.robots.signingKeyDir);
  if ("missing" in signingKey) {
    logger.warn(
      { event: "signing.key_missing", reason: signingKey.missing },
      "mission dispatch unavailable",
    );
  } else {
    logger.info({ event: "signing.key_loaded", key_id: signingKey.keyId }, "signing key loaded");
  }
  const app = await buildServer({
    config,
    db,
    logger,
    live: { bus: liveBus },
    objectStore: config.objectStore,
    maps: { maxPcdBytes: config.maps.maxPcdBytes },
    routePlans: config.routePlans,
    robots: {
      signer,
      signingKey,
      hostname: config.robots.hostname,
      ratePerMin: config.robots.enrollmentRatePerMin,
    },
    users: {
      broker,
      ratePerPersonHour: config.users.ratePerPersonHour,
      maxOutstanding: config.users.maxOutstanding,
    },
  });

  // Set once the server listens; read by shutdown.
  const anchors: { runner?: AnchorRunner; sweeper?: Sweeper; repair?: RepairTimer } = {};
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "shutting down");
    app.lifecycle.shuttingDown = true;
    const timer = setTimeout(() => {
      logger.error("shutdown timed out");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref();
    Promise.all([anchors.runner?.stop(5_000), anchors.sweeper?.stop(), anchors.repair?.stop()])
      .then(() => app.close())
      .then(() => liveBus.close())
      .then(() => db.close())
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        logger.error({ err }, "shutdown failed");
        process.exit(1);
      });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  await app.listen({ host: "0.0.0.0", port: PORT });
  // Anchors outside the database (F-05, Technical Plan §7); the first run is one interval after start.
  anchors.runner = startAnchorRunner({
    db,
    logger,
    intervalS: config.audit.anchorIntervalS,
    dir: config.audit.anchorDir,
  });
  // Ended sessions are deleted every 10 minutes (F-04, Technical Plan §1).
  anchors.sweeper = startSweeper({ db, logger, idleS: config.auth.sessionIdleS });
  // Invitation leftovers (F-31, Technical Plan §8), every USERS_REPAIR_INTERVAL_H hours.
  anchors.repair = startRepair({
    db,
    broker,
    logger,
    intervalMs: config.users.repairIntervalH * 3_600_000,
  });
}

/** True when this file is the process's entry point, not imported by a test. */
function isEntryPoint(): boolean {
  const started = process.argv[1];
  if (started === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(started)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((err: unknown) => {
    createLogger(SERVICE_NAME).fatal({ err }, "api failed to start");
    process.exit(1);
  });
}
