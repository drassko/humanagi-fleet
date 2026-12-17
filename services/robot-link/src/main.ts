/**
 * robot-link (F-08): the only platform component that talks to robots. Robots
 * dial it on port 8443 (rule 1); it accepts a robot only while its certificate
 * is the robot's current one (rule 13, ADR-0045), keeps its presence, and
 * publishes `robot.state` live events.
 */
import {
  certificateList,
  createCoreDb,
  dueCommands,
  openDedicatedClient,
  PgLiveBus,
  resetPresence,
} from "@humanagi/db";
import { linkServerCredentials } from "@humanagi/robot-identity/tls";
import { createLogger } from "@humanagi/shared";
import { CertificateCache } from "./certs/cache.js";
import { CommandPath } from "./commands.js";
import { ConfigError, loadConfig } from "./config.js";
import { DbPresence } from "./presence.js";
import { startReadiness } from "./ready.js";
import { Repo } from "./repo.js";
import { LinkServer } from "./server.js";
import { Stats } from "./stats.js";

export const SERVICE_NAME = "robot-link";
const STOP_DEADLINE_MS = 8_000;

async function main(): Promise<void> {
  const log = createLogger(SERVICE_NAME);
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      log.fatal({ event: "robot_link.config_invalid", err: err.message }, "invalid configuration");
      process.exit(2);
    }
    throw err;
  }
  log.level = config.logLevel;

  const core = createCoreDb(config.db, {
    tenantRole: "humanagi_robot_link_rw",
    applicationName: "humanagi-robot-link",
    max: 6,
    onIdleError: (err) => log.warn({ err }, "idle database connection failed"),
    onAfterCommitError: (err) => log.error({ err }, "after-commit work failed"),
  });
  const certificates = openDedicatedClient(config.db, {
    applicationName: "humanagi-robot-link-certificates",
  });
  const bus = new PgLiveBus(config.db, {
    applicationName: "humanagi-robot-link-live",
    channels: ["hf_live_robot"],
    onWarning: (message, err) => log.warn({ err }, message),
  });
  const stats = new Stats();

  // A starting robot-link holds no streams: rows left connected are reset. If
  // the database is down now, the 60 s leases end them instead.
  try {
    const reset = await resetPresence(certificates);
    log.info({ event: "robot_link.presence_reset", rows: reset }, "presence reset");
  } catch (err) {
    log.warn({ event: "robot_link.presence_reset_failed", err }, "presence not reset");
  }

  const cache = new CertificateCache({ load: () => certificateList(certificates), log });
  // The server is created below; the command path asks it for a robot's stream.
  const holder: { server?: LinkServer } = {};
  const commands = new CommandPath({
    repo: new Repo(core),
    bus,
    stats,
    log,
    connection: (tenantId, robotId) => holder.server?.connection(tenantId, robotId),
    siteOf: (tenantId, robotId) => cache.entry(tenantId, robotId)?.siteId,
    due: () => dueCommands(certificates),
  });
  const link = new LinkServer({
    credentials: linkServerCredentials(config.tls),
    cache,
    presence: new DbPresence(core, bus, stats, log),
    stats,
    log,
    commands: {
      ready: (c) => void commands.wake(c.identity.tenantId, c.identity.robotId),
      ack: (c, ack) => void commands.answer(c, ack),
    },
  });
  holder.server = link;

  await bus.start();
  bus.subscribe(
    (event) => {
      if (event.type === "robot.certificate.changed") cache.reloadSoon();
      // api's wake-up (F-08 §7): deliver that robot's queued commands now.
      if (event.type === "robot.command.queued" && event.robotId) {
        void commands.wake(event.tenantId, event.robotId);
      }
    },
    () => cache.reloadSoon(),
  );
  await cache.start();
  const port = await link.listen(config.listenPort);
  commands.start();
  const stopReadiness = startReadiness(config.readyFile, () => ({
    state: cache.state(),
    ageMs: cache.ageMs(),
    connected: link.connectionCount(),
  }));
  stats.start(log, () => ({
    connected: link.connectionCount(),
    answers_buffered: commands.buffer.size,
    cache_state: cache.state(),
    cache_age_ms: cache.ageMs(),
  }));
  log.info({ event: "robot_link.started", port }, "robot-link listening");

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log.info({ event: "robot_link.stopping", signal }, "robot-link stopping");
    const deadline = setTimeout(() => process.exit(1), STOP_DEADLINE_MS);
    deadline.unref();
    void (async () => {
      await link.close();
      // Buffered answers get one last chance; what remains is logged as unrecorded.
      await commands.drain();
      commands.stop();
      cache.stop();
      stats.stop();
      stopReadiness();
      await Promise.allSettled([bus.close(), certificates.close(), core.close()]);
      process.exit(0);
    })();
  };
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err: unknown) => {
    createLogger(SERVICE_NAME).fatal({ err }, "robot-link failed to start");
    process.exit(1);
  });
}
