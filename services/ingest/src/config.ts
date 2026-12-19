/**
 * ingest's configuration (F-12, docs/designs/F-12-upload-integrity.md, plan P4):
 * read from the environment once at start-up. A missing required value, or a
 * value out of range, stops start-up. Error messages name the variable, never
 * its value, so no secret reaches a log.
 */
import type { DbConnectionConfig } from "@humanagi/db";
import type { TlsFiles } from "@humanagi/robot-identity/tls";

export interface StorageConfig {
  /** https://objectstore:9000 */
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  /** The internal service CA the object store's certificate is checked against. */
  caFile: string;
}

export interface Config {
  db: DbConnectionConfig;
  /** The robot-facing server certificate, its key, and the robot CA chain. */
  tls: TlsFiles;
  storage: StorageConfig;
  /** The port ingest listens on inside the container (published as INGEST_PORT). */
  listenPort: number;
  /** The largest data file, in bytes (default 2 GiB). */
  maxFileBytes: number;
  sweepIntervalS: number;
  /** Idle time after which an upload is reset and its staging deleted. */
  stagingIdleS: number;
  /** Age below which a staging prefix with no upload is kept. */
  orphanGraceS: number;
  /** INGEST_TEST_HOOKS=1: the fault points read faultFile (dev override only). */
  testHooks: boolean;
  faultFile: string | undefined;
  logLevel: string;
  /** Where the readiness file is written. */
  readyFile: string;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") throw new ConfigError(`${name} is required`);
  return value;
}

function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const tlsDir = required(env, "TLS_DIR");
  const endpoint = required(env, "S3_ENDPOINT");
  if (!endpoint.startsWith("https://")) throw new ConfigError("S3_ENDPOINT must be an https URL");
  const testHooks = env["INGEST_TEST_HOOKS"] === "1";
  return {
    db: {
      host: required(env, "DB_HOST"),
      port: integer(env, "DB_PORT", 5432, 1, 65_535),
      database: required(env, "DB_NAME"),
      user: required(env, "DB_USER"),
      password: required(env, "DB_PASSWORD"),
      caFile: `${tlsDir}/ca.pem`,
    },
    tls: {
      cert: `${tlsDir}/robot-server.pem`,
      key: `${tlsDir}/robot-server.key`,
      ca: `${tlsDir}/robot-chain.pem`,
    },
    storage: {
      endpoint,
      bucket: required(env, "S3_BUCKET"),
      accessKey: required(env, "S3_ACCESS_KEY"),
      secretKey: required(env, "S3_SECRET_KEY"),
      caFile: `${tlsDir}/ca.pem`,
    },
    listenPort: integer(env, "LISTEN_PORT", 8444, 1, 65_535),
    maxFileBytes: integer(env, "INGEST_MAX_FILE_BYTES", 2 * 1024 ** 3, 1, 64 * 1024 ** 3),
    sweepIntervalS: integer(env, "INGEST_SWEEP_INTERVAL_S", 600, 1, 86_400),
    stagingIdleS: integer(env, "INGEST_STAGING_IDLE_S", 86_400, 1, 30 * 86_400),
    orphanGraceS: integer(env, "INGEST_ORPHAN_GRACE_S", 3_600, 1, 30 * 86_400),
    testHooks,
    faultFile: testHooks ? env["INGEST_FAULT_FILE"] || undefined : undefined,
    logLevel: env["LOG_LEVEL"] || "info",
    readyFile: env["READY_FILE"] || "/tmp/ready",
  };
}
