import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createLogger } from "@humanagi/shared";
import { loadConfig } from "./config.js";
import { createDb } from "./db/index.js";
import { buildServer } from "./server.js";

export const SERVICE_NAME = "api";
const PORT = 8443;
const SHUTDOWN_TIMEOUT_MS = 10_000;

/** Starts the API: HTTPS on api:8443 inside the Docker network (not published). */
export async function main(): Promise<void> {
  const logger = createLogger(SERVICE_NAME);
  const config = loadConfig(process.env);
  logger.level = config.logLevel;
  const db = createDb(config.db, {
    onIdleError: (err) => logger.warn({ err }, "idle database connection failed"),
  });
  const app = await buildServer({ config, db, logger });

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
    app
      .close()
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
