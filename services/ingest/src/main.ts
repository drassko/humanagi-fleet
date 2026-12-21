/**
 * ingest (F-12): robots upload their run manifests and captures here, on port
 * 8444 of the robot hostname, one Ingest.Upload stream per file. Files go to
 * object storage, metadata to PostgreSQL, and every verified capture gets a
 * ready-for-analysis row in the same transaction (rule 11, ADR-0046). It
 * accepts a robot only while its certificate is current, and fails closed when
 * the certificate list can't be loaded (ADR-0045 note).
 */
import {
  abandonedCaptures,
  certificateList,
  createCoreDb,
  openDedicatedClient,
  PgLiveBus,
  receivingUploads,
  sweepStale,
} from "@humanagi/db";
import { CertificateCache } from "@humanagi/robot-identity/cache";
import { linkServerCredentials } from "@humanagi/robot-identity/tls";
import { createLogger } from "@humanagi/shared";
import { ConfigError, loadConfig } from "./config.js";
import { faultHook } from "./fault.js";
import { startReadiness } from "./ready.js";
import { IngestServer } from "./server.js";
import { Stats } from "./stats.js";
import { S3Storage } from "./storage.js";
import { Sweeper } from "./sweeper.js";
import { bindIngestDb } from "./upload.js";

export const SERVICE_NAME = "ingest";
const STOP_DEADLINE_MS = 8_000;
/** The certificate list's stale limit, and the ceiling set equal to it: fail closed (§7). */
const STALE_MS = 60_000;
const BUCKET_CHECK_MS = 30_000;

async function main(): Promise<void> {
  const log = createLogger(SERVICE_NAME);
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      log.fatal({ event: "ingest.config_invalid", err: err.message }, "invalid configuration");
      process.exit(2);
    }
    throw err;
  }
  log.level = config.logLevel;
  if (config.testHooks) log.warn({ event: "ingest.test_hooks_on" }, "test hooks are on (dev only)");

  const core = createCoreDb(config.db, {
    tenantRole: "humanagi_ingest_rw",
    applicationName: "humanagi-ingest",
    max: 10,
    onIdleError: (err) => log.warn({ err }, "idle database connection failed"),
    onAfterCommitError: (err) => log.error({ err }, "after-commit work failed"),
  });
  const dedicated = openDedicatedClient(config.db, { applicationName: "humanagi-ingest-sweeper" });
  const bus = new PgLiveBus(config.db, {
    applicationName: "humanagi-ingest-live",
    channels: ["hf_live_robot"],
    onWarning: (message, err) => log.warn({ err }, message),
  });
  const storage = new S3Storage(config.storage);
  const stats = new Stats();

  const cache = new CertificateCache({
    load: () => certificateList(dedicated),
    log,
    staleMs: STALE_MS,
    ceilingMs: STALE_MS,
    eventPrefix: "ingest",
  });
  const server = new IngestServer({
    credentials: linkServerCredentials(config.tls),
    cache,
    db: bindIngestDb(core, bus),
    storage,
    stats,
    log,
    maxFileBytes: config.maxFileBytes,
    fault: faultHook(config.faultFile),
  });

  // The bucket must be reachable before ingest is ready; checked again every 30 s.
  let bucket = false;
  const checkBucket = async (): Promise<void> => {
    try {
      await storage.ensureBucket();
      if (!bucket) log.info({ event: "ingest.bucket_ok" }, "bucket reachable");
      bucket = true;
    } catch (err) {
      if (bucket) log.error({ event: "ingest.bucket_failed", err }, "bucket unreachable");
      bucket = false;
    }
  };
  await checkBucket();
  const bucketTimer = setInterval(() => void checkBucket(), BUCKET_CHECK_MS);
  bucketTimer.unref();

  await bus.start();
  bus.subscribe(
    (event) => {
      if (event.type === "robot.certificate.changed") cache.reloadSoon();
    },
    () => cache.reloadSoon(),
  );
  await cache.start();
  const port = await server.listen(config.listenPort);

  const sweeper = new Sweeper({
    db: {
      sweepStale: (s) => sweepStale(dedicated, s),
      receivingUploads: () => receivingUploads(dedicated),
      abandonedCaptures: (since) => abandonedCaptures(dedicated, since),
    },
    storage,
    stats,
    log,
    intervalS: config.sweepIntervalS,
    idleS: config.stagingIdleS,
    graceS: config.orphanGraceS,
  });
  sweeper.start();

  const stopReadiness = startReadiness(config.readyFile, () => ({
    state: cache.state(),
    ageMs: cache.ageMs(),
    bucket,
    streams: server.streamCount(),
  }));
  stats.start(log, () => ({
    open_streams: server.streamCount(),
    cache_state: cache.state(),
    cache_age_ms: cache.ageMs(),
    staging_folders: sweeper.stagingFolders(),
    bucket,
  }));
  log.info({ event: "ingest.started", port }, "ingest listening");

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log.info({ event: "ingest.stopping", signal }, "ingest stopping");
    const deadline = setTimeout(() => process.exit(1), STOP_DEADLINE_MS);
    deadline.unref();
    void (async () => {
      clearInterval(bucketTimer);
      sweeper.stop();
      await server.close();
      cache.stop();
      stats.stop();
      stopReadiness();
      storage.close();
      await Promise.allSettled([bus.close(), dedicated.close(), core.close()]);
      process.exit(0);
    })();
  };
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err: unknown) => {
    createLogger(SERVICE_NAME).fatal({ err }, "ingest failed to start");
    process.exit(1);
  });
}
