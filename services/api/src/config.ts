import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The database part of the configuration: all `createDb` needs. */
export interface DbConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** Path to the internal CA certificate (ADR-0030). */
  caFile: string;
}

export interface TlsConfig {
  cert: Buffer;
  key: Buffer;
  ca: Buffer;
}

export interface Config {
  db: DbConfig;
  tls: TlsConfig;
  logLevel: string;
  nodeEnv: string;
  /** The audit anchor runner (F-05, Technical Plan §7). */
  audit: { anchorIntervalS: number; anchorDir: string };
}

export type Env = Readonly<Record<string, string | undefined>>;
type ReadFile = (path: string) => Buffer;

/** Thrown for a missing or invalid variable. The message names the variable, never a value. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

function required(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") {
    throw new ConfigError(`Missing required environment variable ${name}`);
  }
  return value;
}

function port(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new ConfigError(`Environment variable ${name} must be a port number`);
  }
  return value;
}

function anchorInterval(env: Env): number {
  const raw = env["AUDIT_ANCHOR_INTERVAL_S"];
  if (raw === undefined || raw === "") return 300;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 60) {
    throw new ConfigError("AUDIT_ANCHOR_INTERVAL_S must be at least 60");
  }
  return value;
}

/** Reads the API configuration from the environment (variables set in docker-compose.yml). */
export function loadConfig(env: Env, readFile: ReadFile = (path) => readFileSync(path)): Config {
  const tlsDir = required(env, "TLS_DIR");
  const caFile = join(tlsDir, "ca.pem");
  return {
    db: {
      host: required(env, "DB_HOST"),
      port: port(env, "DB_PORT", 5432),
      database: required(env, "DB_NAME"),
      user: required(env, "DB_USER"),
      password: required(env, "DB_PASSWORD"),
      caFile,
    },
    tls: {
      cert: readFile(join(tlsDir, "tls.pem")),
      key: readFile(join(tlsDir, "tls.key")),
      ca: readFile(caFile),
    },
    logLevel: env.LOG_LEVEL && env.LOG_LEVEL !== "" ? env.LOG_LEVEL : "info",
    nodeEnv: env.NODE_ENV && env.NODE_ENV !== "" ? env.NODE_ENV : "production",
    audit: {
      anchorIntervalS: anchorInterval(env),
      anchorDir:
        env["AUDIT_ANCHOR_DIR"] && env["AUDIT_ANCHOR_DIR"] !== ""
          ? env["AUDIT_ANCHOR_DIR"]
          : "/var/lib/humanagi/audit-anchors",
    },
  };
}
