import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config.js";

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
