/**
 * robot-link (F-08): the only platform component that talks to robots. Robots
 * dial it on port 8443 (rule 1); it accepts a robot only while its certificate
 * is the robot's current one (rule 13, ADR-0045), keeps its presence, delivers
 * commands, samples telemetry, stores robot events (F-46), and publishes
 * `robot.state` and `robot.pose` live events.
 */
import {
  certificateList,
  createCoreDb,
  dueCommands,
  notificationQueueUsage,
  openDedicatedClient,
  PgLiveBus,
  pruneTelemetry,
  resetPresence,
  writeTelemetry,
} from "@humanagi/db";
import { linkServerCredentials } from "@humanagi/robot-identity/tls";
import { createLogger } from "@humanagi/shared";
import { TokenBucket } from "./budget.js";
import { CertificateCache } from "@humanagi/robot-identity/cache";
import { CommandPath } from "./commands.js";
import { ConfigError, loadConfig } from "./config.js";
import { PosePublisher } from "./pose-events.js";
import { DbEvents } from "./events.js";
import { DbPresence } from "./presence.js";
import { startReadiness } from "./ready.js";
import { Repo } from "./repo.js";
import { LinkServer } from "./server.js";
import { Stats } from "./stats.js";
import { SAMPLE_MS, TelemetrySampler } from "./telemetry.js";
import { liveEventHandler } from "./live-events.js";

export const SERVICE_NAME = "robot-link";
const STOP_DEADLINE_MS = 8_000;
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
const QUEUE_POLL_MS = 60_000;
/** Above this notification queue usage a warning is logged (F-08 §9). */
const QUEUE_WARN = 0.1;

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
  const presence = new DbPresence(core, bus, stats, log);
  const events = new DbEvents(core, stats, log);
  const link = new LinkServer({
    credentials: linkServerCredentials(config.tls),
    cache,
    presence,
    events,
    stats,
    log,
    commands: {
      ready: (c) => void commands.wake(c.identity.tenantId, c.identity.robotId),
      ack: (c, ack) => void commands.answer(c, ack),
    },
  });
  holder.server = link;

  await bus.start();
  const live = liveEventHandler({ cache, commands });
  bus.subscribe(live.onEvent, live.onGap);
  await cache.start();
  const port = await link.listen(config.listenPort);
  commands.start();

  // Telemetry and pose events (F-08 §9). At 1 Hz the events come from the
  // sampler's tick; above it, from their own timer.
  const connections = () => link.allConnections();
  const sampler = new TelemetrySampler({
    connections,
    write: (tenantId, rows) =>
      writeTelemetry(core, tenantId, rows, { requestId: "robot-link:telemetry" }),
    stats,
    log,
  });
  const poses = new PosePublisher({
    connections,
    publish: (event) => bus.publish(event),
    bucket: new TokenBucket(config.poseNotifyBudget),
    stats,
    log,
  });
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => Promise<unknown>) => {
    const t = setInterval(() => void fn().catch(() => undefined), ms);
    t.unref();
    timers.push(t);
  };
  if (config.poseEventHz === 1) {
    every(SAMPLE_MS, async () => {
      await sampler.tick();
      await poses.tick();
    });
  } else {
    every(SAMPLE_MS, () => sampler.tick());
    every(Math.round(1000 / config.poseEventHz), () => poses.tick());
  }

  // Retention: telemetry, state changes and events older than 90 days, at start-up
  // and every 24 h (spike A; ADR-0052).
  const prune = async () => {
    try {
      const chunks = await pruneTelemetry(certificates);
      log.info(
        { event: "robot_link.telemetry.pruned", chunks },
        "old telemetry, state changes and events dropped",
      );
    } catch (err) {
      log.warn({ event: "robot_link.telemetry.prune_failed", err }, "telemetry not pruned");
    }
  };
  void prune();
  every(PRUNE_EVERY_MS, prune);

  // PostgreSQL's notification queue, for the stats line; a warning above 10 %. Polled at
  // start-up and then every minute, so each stats line has a recent value.
  let queueUsage: number | null = null;
  const pollQueue = async () => {
    try {
      queueUsage = await notificationQueueUsage(certificates);
      if (queueUsage > QUEUE_WARN) {
        log.warn(
          { event: "robot_link.notify_queue_high", usage: queueUsage },
          "PostgreSQL's notification queue is filling",
        );
      }
    } catch {
      queueUsage = null;
    }
  };
  void pollQueue();
  every(QUEUE_POLL_MS, pollQueue);
  const stopReadiness = startReadiness(config.readyFile, () => ({
    state: cache.state(),
    ageMs: cache.ageMs(),
    connected: link.connectionCount(),
  }));
  stats.start(log, () => ({
    connected: link.connectionCount(),
    answers_buffered: commands.buffer.size,
    ack_latency_p99_ms: commands.takeAckLatencyP99(),
    notify_queue_usage: queueUsage,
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
      for (const t of timers) clearInterval(t);
      await link.close();
      // Buffered answers get one last chance; what remains is logged as unrecorded.
      await commands.drain();
      // Then the close writes link.close() queued, so each robot's close row is
      // recorded before the pool closes (F-45 CUJ 4), and the events still queued
      // (F-46 Technical Plan §6).
      await Promise.all([presence.drain(), events.drain()]);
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
