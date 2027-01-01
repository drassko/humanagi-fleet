import { describe, expect, it } from "vitest";
import {
  ConfigError,
  loadBrokerConfig,
  loadConfig,
  loadLifetimes,
  loadProvisionConfig,
  loadRealmConfig,
} from "./config.js";

const SECRET = "s3cr3t-db-password";
const ENV = {
  DB_HOST: "postgres",
  DB_PORT: "5432",
  DB_NAME: "humanagi",
  DB_USER: "humanagi_api",
  DB_PASSWORD: SECRET,
  TLS_DIR: "/etc/humanagi/tls",
  NODE_ENV: "production",
  LOG_LEVEL: "debug",
  PUBLIC_ORIGIN: "https://localhost:8443",
  OIDC_INTERNAL_URL: "https://keycloak:8443/auth",
  KEYCLOAK_CONSOLE_CLIENT_SECRET: "console-secret-value",
  AUTH_COOKIE_KEY: Buffer.alloc(32, 7).toString("base64url"),
  PROVISION_BROKER_URL: "https://provision-broker:8445",
  ROBOT_HOSTNAME: "robots.localhost:8443",
};
const readFile = (path: string) => Buffer.from(`contents of ${path}`);

describe("loadConfig", () => {
  it("reads the database settings and the TLS files", () => {
    const config = loadConfig(ENV, readFile);
    expect(config.db).toEqual({
      host: "postgres",
      port: 5432,
      database: "humanagi",
      user: "humanagi_api",
      password: SECRET,
      caFile: "/etc/humanagi/tls/ca.pem",
    });
    expect(config.tls.cert.toString()).toBe("contents of /etc/humanagi/tls/tls.pem");
    expect(config.tls.key.toString()).toBe("contents of /etc/humanagi/tls/tls.key");
    expect(config.logLevel).toBe("debug");
  });

  it.each(["DB_HOST", "DB_NAME", "DB_USER", "DB_PASSWORD", "TLS_DIR"])(
    "names a missing %s and prints no value",
    (name) => {
      const env = { ...ENV, [name]: undefined };
      let error: unknown;
      try {
        loadConfig(env, readFile);
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as Error).message;
      expect(message).toContain(name);
      for (const value of Object.values(ENV)) expect(message).not.toContain(value);
    },
  );

  it("treats an empty value as missing", () => {
    expect(() => loadConfig({ ...ENV, DB_PASSWORD: "" }, readFile)).toThrow("DB_PASSWORD");
  });

  it("refuses a port that is not a number, without printing it", () => {
    expect(() => loadConfig({ ...ENV, DB_PORT: "secretish" }, readFile)).toThrow(
      "Environment variable DB_PORT must be a port number",
    );
  });

  it("defaults the log level and environment", () => {
    const config = loadConfig({ ...ENV, LOG_LEVEL: undefined, NODE_ENV: undefined }, readFile);
    expect(config.logLevel).toBe("info");
    expect(config.nodeEnv).toBe("production");
  });
});

describe("audit anchor settings (F-05)", () => {
  it("defaults to every 300 s into /var/lib/humanagi/audit-anchors", () => {
    expect(loadConfig(ENV, readFile).audit).toEqual({
      anchorIntervalS: 300,
      anchorDir: "/var/lib/humanagi/audit-anchors",
    });
  });

  it("reads AUDIT_ANCHOR_INTERVAL_S and AUDIT_ANCHOR_DIR", () => {
    const env = { ...ENV, AUDIT_ANCHOR_INTERVAL_S: "60", AUDIT_ANCHOR_DIR: "/tmp/anchors" };
    expect(loadConfig(env, readFile).audit).toEqual({
      anchorIntervalS: 60,
      anchorDir: "/tmp/anchors",
    });
  });

  it.each(["59", "0", "abc", "1.5"])("refuses AUDIT_ANCHOR_INTERVAL_S=%s", (value) => {
    expect(() => loadConfig({ ...ENV, AUDIT_ANCHOR_INTERVAL_S: value }, readFile)).toThrow(
      "AUDIT_ANCHOR_INTERVAL_S must be at least 60",
    );
  });
});

describe("auth settings (F-04)", () => {
  it("reads the origin, the internal URL, the cookie key and the default lifetimes", () => {
    const { auth } = loadConfig(ENV, readFile);
    expect(auth).toMatchObject({
      publicOrigin: "https://localhost:8443",
      oidcInternalUrl: "https://keycloak:8443/auth",
      sessionIdleS: 1800,
      sessionMaxS: 36000,
      mfaMaxAgeS: 36000,
      rateLimitPerMin: 10,
    });
    expect(auth.cookieKey.length).toBe(32);
  });

  it("refuses a cookie key that is not 32 bytes of base64url, without printing it", () => {
    for (const bad of ["short", Buffer.alloc(24).toString("base64url"), "not/base64+url=="]) {
      expect(() => loadConfig({ ...ENV, AUTH_COOKIE_KEY: bad }, readFile)).toThrow(
        "AUTH_COOKIE_KEY must be base64url of exactly 32 bytes",
      );
    }
  });

  it("refuses an origin with a path or plain http", () => {
    for (const bad of ["http://localhost:8443", "https://localhost:8443/", "https://x/auth"]) {
      expect(() => loadConfig({ ...ENV, PUBLIC_ORIGIN: bad }, readFile)).toThrow("PUBLIC_ORIGIN");
    }
  });

  it("refuses a second-factor window longer than the session", () => {
    expect(() => loadLifetimes({ AUTH_SESSION_MAX_S: "3600", AUTH_MFA_MAX_AGE_S: "7200" })).toThrow(
      "AUTH_MFA_MAX_AGE_S must not exceed AUTH_SESSION_MAX_S",
    );
    expect(loadLifetimes({ AUTH_SESSION_MAX_S: "3600" }).mfaMaxAgeS).toBe(3600);
  });
});

describe("loadRealmConfig and loadProvisionConfig (F-04)", () => {
  const realmEnv = {
    OIDC_INTERNAL_URL: "https://keycloak:8443/auth",
    KEYCLOAK_ADMIN_USER: "admin",
    KEYCLOAK_ADMIN_PASSWORD: "bootstrap-pw",
    KEYCLOAK_REALM_ADMIN_CLIENT_SECRET: "realm-admin-secret",
    KEYCLOAK_CONSOLE_CLIENT_SECRET: "console-secret",
    KEYCLOAK_PROVISIONER_CLIENT_SECRET: "provisioner-secret",
    PUBLIC_ORIGIN: "https://localhost:8443",
  };

  it("reads the realm script's settings without any database variable", () => {
    expect(loadRealmConfig(realmEnv)).toMatchObject({ testClient: false, sessionIdleS: 1800 });
    expect(loadRealmConfig({ ...realmEnv, KEYCLOAK_TEST_CLIENT: "1" }).testClient).toBe(true);
  });

  it("reads provisioning's platform database login and code lifetime", () => {
    const config = loadProvisionConfig({
      ...realmEnv,
      DB_HOST: "postgres",
      DB_NAME: "humanagi",
      PLATFORM_DB_PASSWORD: "platform-pw",
      TLS_DIR: "/etc/humanagi/tls",
    });
    expect(config.db.user).toBe("humanagi_platform");
    expect(config.codeTtlS).toBe(259200);
  });
});

describe("F-31 settings", () => {
  it("reads the broker URL, api's client certificate and the defaults", () => {
    const { users } = loadConfig(ENV, readFile);
    expect(users.brokerUrl).toBe("https://provision-broker:8445");
    expect(users.brokerTls.cert.toString()).toBe("contents of /etc/humanagi/tls/client.pem");
    expect(users.brokerTls.key.toString()).toBe("contents of /etc/humanagi/tls/client.key");
    expect(users).toMatchObject({
      ratePerPersonHour: 30,
      maxOutstanding: 500,
      lockConnections: 4,
      repairIntervalH: 6,
    });
  });

  it("refuses a missing broker URL and a bad setting", () => {
    expect(() => loadConfig({ ...ENV, PROVISION_BROKER_URL: undefined }, readFile)).toThrow(
      "PROVISION_BROKER_URL",
    );
    expect(() => loadConfig({ ...ENV, INVITATION_LOCK_CONNECTIONS: "0" }, readFile)).toThrow(
      "INVITATION_LOCK_CONNECTIONS",
    );
  });

  // F-07 (plan item 19): the robot hostname, the robot CA directory and the enrollment rate.
  it("reads the robot settings, with defaults", () => {
    expect(loadConfig(ENV, readFile).robots).toEqual({
      hostname: "robots.localhost:8443",
      caDir: "/etc/humanagi/robot-ca",
      // F-18a: the platform signing key's folder.
      signingKeyDir: "/etc/humanagi/signing",
      enrollmentRatePerMin: 30,
    });
    const set = loadConfig(
      {
        ...ENV,
        ROBOT_HOSTNAME: "[fd00::1]:443",
        ROBOT_CA_DIR: "/x",
        SIGNING_KEY_DIR: "/y",
        ENROLLMENT_RATE_PER_MIN: "5",
      },
      readFile,
    );
    expect(set.robots).toEqual({
      hostname: "[fd00::1]:443",
      caDir: "/x",
      signingKeyDir: "/y",
      enrollmentRatePerMin: 5,
    });
  });

  // F-13 (§6): the largest point cloud a signed upload accepts.
  it("reads the map upload limit, with its 64 MiB default", () => {
    expect(loadConfig(ENV, readFile).maps).toEqual({ maxPcdBytes: 67_108_864 });
    expect(loadConfig({ ...ENV, MAP_MAX_PCD_BYTES: "1048576" }, readFile).maps).toEqual({
      maxPcdBytes: 1_048_576,
    });
    expect(() => loadConfig({ ...ENV, MAP_MAX_PCD_BYTES: "0" }, readFile)).toThrow(
      "MAP_MAX_PCD_BYTES",
    );
  });

  // F-16 (§8): the plan caps.
  it("reads the route plan caps, with their defaults of 10 and 6", () => {
    expect(loadConfig(ENV, readFile).routePlans).toEqual({ maxPending: 10, maxPendingTenant: 6 });
    expect(
      loadConfig(
        { ...ENV, ROUTE_PLAN_MAX_PENDING: "20", ROUTE_PLAN_MAX_PENDING_TENANT: "12" },
        readFile,
      ).routePlans,
    ).toEqual({ maxPending: 20, maxPendingTenant: 12 });
    expect(() => loadConfig({ ...ENV, ROUTE_PLAN_MAX_PENDING: "0" }, readFile)).toThrow(
      "ROUTE_PLAN_MAX_PENDING",
    );
    expect(() => loadConfig({ ...ENV, ROUTE_PLAN_MAX_PENDING_TENANT: "x" }, readFile)).toThrow(
      "ROUTE_PLAN_MAX_PENDING_TENANT",
    );
  });

  it("refuses a missing robot hostname, or one without a port", () => {
    expect(() => loadConfig({ ...ENV, ROBOT_HOSTNAME: undefined }, readFile)).toThrow(
      "ROBOT_HOSTNAME",
    );
    expect(() => loadConfig({ ...ENV, ROBOT_HOSTNAME: "robots.localhost" }, readFile)).toThrow(
      "ROBOT_HOSTNAME",
    );
  });

  // F-12 (§9): object storage for signed links is optional, all four settings or none.
  it("reads the object store's settings only when S3_ENDPOINT is set, without printing the secret", () => {
    expect(loadConfig(ENV, readFile).objectStore).toBeUndefined();
    const s3 = {
      S3_ENDPOINT: "https://objectstore:9000",
      S3_BUCKET: "humanagi",
      S3_ACCESS_KEY: "access-synthetic",
      S3_SECRET_KEY: "s3-secret-marker",
    };
    expect(loadConfig({ ...ENV, ...s3 }, readFile).objectStore).toEqual({
      endpoint: "https://objectstore:9000",
      bucket: "humanagi",
      accessKey: "access-synthetic",
      secretKey: "s3-secret-marker",
    });
    expect(() => loadConfig({ ...ENV, ...s3, S3_SECRET_KEY: undefined }, readFile)).toThrow(
      "S3_SECRET_KEY",
    );
    try {
      loadConfig({ ...ENV, ...s3, S3_ENDPOINT: "http://s3-secret-marker" }, readFile);
      throw new Error("not refused");
    } catch (err) {
      expect((err as Error).message).toContain("S3_ENDPOINT");
      expect((err as Error).message).not.toContain("s3-secret-marker");
    }
  });

  // F-39 (plan item 20): the broker gains the provisioner login and the public origin.
  const brokerEnv = {
    TLS_DIR: "/etc/humanagi/tls",
    OIDC_INTERNAL_URL: "https://keycloak:8443/auth",
    KEYCLOAK_PROVISIONER_CLIENT_SECRET: "provisioner-secret",
    PUBLIC_ORIGIN: "https://localhost:8443",
    DB_HOST: "postgres",
    DB_NAME: "humanagi",
    PROVISIONER_DB_PASSWORD: SECRET,
  };

  it("reads the broker's configuration, with the provisioner's database login", () => {
    const cfg = loadBrokerConfig(brokerEnv, readFile);
    expect(cfg).toMatchObject({
      keycloakUrl: "https://keycloak:8443/auth",
      publicOrigin: "https://localhost:8443",
      port: 8445,
      healthPort: 8446,
      db: {
        host: "postgres",
        port: 5432,
        database: "humanagi",
        user: "humanagi_provisioner",
        password: SECRET,
        caFile: "/etc/humanagi/tls/ca.pem",
      },
    });
    expect(cfg.tls.cert.toString()).toBe("contents of /etc/humanagi/tls/tls.pem");
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
  ])("refuses a %s provisioner password, naming the variable only", (_label, value) => {
    const env = { ...brokerEnv, PROVISIONER_DB_PASSWORD: value };
    expect(() => loadBrokerConfig(env, readFile)).toThrow("PROVISIONER_DB_PASSWORD");
  });
});
