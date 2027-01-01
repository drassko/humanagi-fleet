import type { ObjectStoreConfig } from "./storage/sign.js";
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
  /** Sign-in and sessions (F-04, Technical Plan §1 and §12). */
  auth: AuthConfig;
  /** Users, roles and sites (F-31, Technical Plan §3, §4, §8). */
  users: UsersConfig;
  /** Robot registration and enrollment (F-07, Technical Plan §6, §8). */
  robots: RobotsConfig;
  /**
   * Object storage for signed file links (F-12 §9); undefined when S3_ENDPOINT
   * is not set, and then capture links are null. api only signs: it opens no
   * connection to object storage.
   */
  objectStore: ObjectStoreConfig | undefined;
  /** Map imports (F-13 §6): the largest point cloud a signed upload accepts, in bytes. */
  maps: { maxPcdBytes: number };
  /** Route plans (F-16 §8): the pending plan.route jobs allowed, install-wide and per tenant. */
  routePlans: { maxPending: number; maxPendingTenant: number };
}

/** 64 MiB, about three times the largest sample point cloud (F-13 §6). */
export const DEFAULT_MAP_MAX_PCD_BYTES = 67_108_864;

/** All four S3_* settings, or none (F-12 §9). */
function objectStore(env: Env): ObjectStoreConfig | undefined {
  if (!env["S3_ENDPOINT"]) return undefined;
  const endpoint = httpsUrl(env, "S3_ENDPOINT");
  return {
    endpoint,
    bucket: required(env, "S3_BUCKET"),
    accessKey: required(env, "S3_ACCESS_KEY"),
    secretKey: required(env, "S3_SECRET_KEY"),
  };
}

export interface RobotsConfig {
  /** The robot hostname and port put in enrollment tokens, `name:port` (ADR-0042). */
  hostname: string;
  /** The robot CA intermediate and root, read by the signer only. */
  caDir: string;
  /** The platform signing key (F-18a, ADR-0027): `signing-key.pem`, read by `api` only. */
  signingKeyDir: string;
  enrollmentRatePerMin: number;
}

/** `name:port`, or `[v6]:port`, as an enrollment token carries it (F-07, ADR-0042). */
function robotHostname(env: Env, name: string): string {
  const value = required(env, name);
  if (!/^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\]):[0-9]{1,5}$/.test(value)) {
    throw new ConfigError(`${name} must be name:port, a DNS name and its HTTPS port`);
  }
  return value;
}

export interface UsersConfig {
  /** The provisioning broker, e.g. https://provision-broker:8445 (no trailing slash). */
  brokerUrl: string;
  /** api's client certificate for the broker, and the CA it verifies the broker with. */
  brokerTls: { cert: Buffer; key: Buffer; ca: Buffer };
  brokerTimeoutMs: number;
  ratePerPersonHour: number;
  maxOutstanding: number;
  lockConnections: number;
  repairIntervalH: number;
}

/**
 * The provisioning broker's own configuration (F-31 §3): Keycloak, and from
 * F-39 the `humanagi_provisioner` login, which may only call the provisioning
 * functions (ADR-0040).
 */
export interface BrokerConfig {
  db: DbConfig;
  publicOrigin: string;
  keycloakUrl: string;
  provisionerSecret: string;
  port: number;
  healthPort: number;
  tls: TlsConfig;
}

/** Session lifetimes, shared by the API and the realm script (F-04, Technical Plan §1). */
export interface Lifetimes {
  sessionIdleS: number;
  sessionMaxS: number;
  mfaMaxAgeS: number;
}

export interface AuthConfig extends Lifetimes {
  /** The browser-facing origin, e.g. https://localhost:8443 (no path). */
  publicOrigin: string;
  /** Keycloak inside the network, e.g. https://keycloak:8443/auth. */
  oidcInternalUrl: string;
  consoleClientSecret: string;
  /** 32 bytes, from base64url (the login cookie's encryption key). */
  cookieKey: Buffer;
  rateLimitPerMin: number;
}

/** The realm script's configuration (F-04, Technical Plan §7); it has no database. */
export interface RealmConfig extends Lifetimes {
  keycloakUrl: string;
  bootstrapUser: string;
  bootstrapPassword: string;
  realmAdminSecret: string;
  consoleClientSecret: string;
  provisionerSecret: string;
  publicOrigin: string;
  testClient: boolean;
}

/** The provisioning commands' configuration (F-04, Technical Plan §8). */
export interface ProvisionConfig {
  db: DbConfig;
  keycloakUrl: string;
  provisionerSecret: string;
  publicOrigin: string;
  codeTtlS: number;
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

function intSetting(env: Env, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new ConfigError(`${name} must be a whole number of at least ${min}`);
  }
  return value;
}

/** An https origin with no path, query or trailing slash. */
function origin(env: Env, name: string): string {
  const raw = required(env, name);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${name} must be an https origin`);
  }
  if (url.protocol !== "https:" || url.origin !== raw) {
    throw new ConfigError(`${name} must be an https origin such as https://localhost:8443`);
  }
  return raw;
}

/** An https URL without a trailing slash. */
function httpsUrl(env: Env, name: string): string {
  const raw = required(env, name);
  if (!/^https:\/\/[^\s]+[^/]$/.test(raw)) {
    throw new ConfigError(`${name} must be an https URL without a trailing slash`);
  }
  return raw;
}

export function loadLifetimes(env: Env): Lifetimes {
  const sessionIdleS = intSetting(env, "AUTH_SESSION_IDLE_S", 1800, 60);
  const sessionMaxS = intSetting(env, "AUTH_SESSION_MAX_S", 36000, 300);
  const mfaMaxAgeS = intSetting(env, "AUTH_MFA_MAX_AGE_S", sessionMaxS, 60);
  if (mfaMaxAgeS > sessionMaxS) {
    throw new ConfigError("AUTH_MFA_MAX_AGE_S must not exceed AUTH_SESSION_MAX_S");
  }
  if (sessionIdleS > sessionMaxS) {
    throw new ConfigError("AUTH_SESSION_IDLE_S must not exceed AUTH_SESSION_MAX_S");
  }
  return { sessionIdleS, sessionMaxS, mfaMaxAgeS };
}

function cookieKey(env: Env): Buffer {
  const raw = required(env, "AUTH_COOKIE_KEY");
  const key = /^[A-Za-z0-9_-]+$/.test(raw) ? Buffer.from(raw, "base64url") : Buffer.alloc(0);
  if (key.length !== 32) {
    throw new ConfigError("AUTH_COOKIE_KEY must be base64url of exactly 32 bytes");
  }
  return key;
}

/** The sign-in part of the configuration (the API tests read it alone). */
export function loadAuth(env: Env): AuthConfig {
  return {
    ...loadLifetimes(env),
    publicOrigin: origin(env, "PUBLIC_ORIGIN"),
    oidcInternalUrl: httpsUrl(env, "OIDC_INTERNAL_URL"),
    consoleClientSecret: required(env, "KEYCLOAK_CONSOLE_CLIENT_SECRET"),
    cookieKey: cookieKey(env),
    rateLimitPerMin: intSetting(env, "AUTH_RATE_LIMIT_PER_MIN", 10, 1),
  };
}

export function loadRealmConfig(env: Env): RealmConfig {
  return {
    ...loadLifetimes(env),
    keycloakUrl: httpsUrl(env, "OIDC_INTERNAL_URL"),
    bootstrapUser: required(env, "KEYCLOAK_ADMIN_USER"),
    bootstrapPassword: required(env, "KEYCLOAK_ADMIN_PASSWORD"),
    realmAdminSecret: required(env, "KEYCLOAK_REALM_ADMIN_CLIENT_SECRET"),
    consoleClientSecret: required(env, "KEYCLOAK_CONSOLE_CLIENT_SECRET"),
    provisionerSecret: required(env, "KEYCLOAK_PROVISIONER_CLIENT_SECRET"),
    publicOrigin: origin(env, "PUBLIC_ORIGIN"),
    testClient: env["KEYCLOAK_TEST_CLIENT"] === "1",
  };
}

/** A platform database login from the environment: host, port and name, and one role's password. */
function dbFromEnv(env: Env, user: string, passwordVariable: string): DbConfig {
  return {
    host: required(env, "DB_HOST"),
    port: port(env, "DB_PORT", 5432),
    database: required(env, "DB_NAME"),
    user,
    password: required(env, passwordVariable),
    caFile: join(required(env, "TLS_DIR"), "ca.pem"),
  };
}

// F-39 (Technical Plan §3): named constants, not settings.
/** How long `api` waits for a platform verb; F-31's verbs keep 10 s. */
export const PLATFORM_VERB_TIMEOUT_MS = 30_000;
/** Tenant creations and re-invites per super admin per hour (D1). */
export const PLATFORM_ACTIONS_PER_HOUR = 20;
/** The broker's transaction pool. */
export const BROKER_DB_CONNECTIONS = 4;
/** The broker's lock pool, separate so a held lock never starves the transactions. */
export const BROKER_LOCK_CONNECTIONS = 2;

/** The platform login alone (F-11): the sensor host commands need no Keycloak. */
export function loadPlatformDbConfig(env: Env): DbConfig {
  return dbFromEnv(env, "humanagi_platform", "PLATFORM_DB_PASSWORD");
}

export function loadProvisionConfig(env: Env): ProvisionConfig {
  return {
    db: dbFromEnv(env, "humanagi_platform", "PLATFORM_DB_PASSWORD"),
    keycloakUrl: httpsUrl(env, "OIDC_INTERNAL_URL"),
    provisionerSecret: required(env, "KEYCLOAK_PROVISIONER_CLIENT_SECRET"),
    publicOrigin: origin(env, "PUBLIC_ORIGIN"),
    codeTtlS: intSetting(env, "AUTH_CODE_TTL_S", 259200, 300),
  };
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
    auth: loadAuth(env),
    users: {
      brokerUrl: httpsUrl(env, "PROVISION_BROKER_URL"),
      brokerTls: {
        cert: readFile(join(tlsDir, "client.pem")),
        key: readFile(join(tlsDir, "client.key")),
        ca: readFile(caFile),
      },
      brokerTimeoutMs: 10_000,
      ratePerPersonHour: intSetting(env, "INVITATION_RATE_PER_PERSON_HOUR", 30, 1),
      maxOutstanding: intSetting(env, "INVITATION_MAX_OUTSTANDING", 500, 1),
      lockConnections: intSetting(env, "INVITATION_LOCK_CONNECTIONS", 4, 1),
      repairIntervalH: intSetting(env, "USERS_REPAIR_INTERVAL_H", 6, 1),
    },
    robots: {
      hostname: robotHostname(env, "ROBOT_HOSTNAME"),
      caDir:
        env["ROBOT_CA_DIR"] && env["ROBOT_CA_DIR"] !== ""
          ? env["ROBOT_CA_DIR"]
          : "/etc/humanagi/robot-ca",
      signingKeyDir:
        env["SIGNING_KEY_DIR"] && env["SIGNING_KEY_DIR"] !== ""
          ? env["SIGNING_KEY_DIR"]
          : "/etc/humanagi/signing",
      enrollmentRatePerMin: intSetting(env, "ENROLLMENT_RATE_PER_MIN", 30, 1),
    },
    objectStore: objectStore(env),
    maps: { maxPcdBytes: intSetting(env, "MAP_MAX_PCD_BYTES", DEFAULT_MAP_MAX_PCD_BYTES, 1) },
    routePlans: {
      maxPending: intSetting(env, "ROUTE_PLAN_MAX_PENDING", 10, 1),
      maxPendingTenant: intSetting(env, "ROUTE_PLAN_MAX_PENDING_TENANT", 6, 1),
    },
  };
}

/** The provisioning broker's configuration (F-31 §3). */
export function loadBrokerConfig(
  env: Env,
  readFile: ReadFile = (path) => readFileSync(path),
): BrokerConfig {
  const tlsDir = required(env, "TLS_DIR");
  return {
    db: dbFromEnv(env, "humanagi_provisioner", "PROVISIONER_DB_PASSWORD"),
    publicOrigin: origin(env, "PUBLIC_ORIGIN"),
    keycloakUrl: httpsUrl(env, "OIDC_INTERNAL_URL"),
    provisionerSecret: required(env, "KEYCLOAK_PROVISIONER_CLIENT_SECRET"),
    port: port(env, "BROKER_PORT", 8445),
    healthPort: port(env, "BROKER_HEALTH_PORT", 8446),
    tls: {
      cert: readFile(join(tlsDir, "tls.pem")),
      key: readFile(join(tlsDir, "tls.key")),
      ca: readFile(join(tlsDir, "ca.pem")),
    },
  };
}
