/**
 * robot-link's configuration (F-08 §16): read from the environment once at
 * start-up. A missing required value, or a value out of range, stops start-up.
 */
import type { DbConnectionConfig } from "@humanagi/db";
import type { TlsFiles } from "@humanagi/robot-identity/tls";

export interface Config {
  db: DbConnectionConfig;
  /** The robot-facing server certificate, its key, and the robot CA chain. */
  tls: TlsFiles;
  /** The port robot-link listens on inside the container (published as ROBOT_LINK_PORT). */
  listenPort: number;
  /** Live pose events per robot per second (F-08 §9). */
  poseEventHz: number;
  /** Install-wide cap on pose notifications per second. */
  poseNotifyBudget: number;
  logLevel: string;
  /** Where the readiness file is written (F-08 §11). */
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
    listenPort: integer(env, "LISTEN_PORT", 8443, 1, 65_535),
    poseEventHz: integer(env, "ROBOT_POSE_EVENT_HZ", 1, 1, 5),
    poseNotifyBudget: integer(env, "ROBOT_POSE_NOTIFY_BUDGET", 400, 50, 400),
    logLevel: env["LOG_LEVEL"] || "info",
    readyFile: env["READY_FILE"] || "/tmp/ready",
  };
}
