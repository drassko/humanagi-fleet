import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config.js";

// Synthetic values; the secrets are marker strings the log check looks for.
const DB_SECRET = "db-secret-marker-5d1c";
const S3_SECRET = "s3-secret-marker-9a7e";
const BASE = {
  DB_HOST: "postgres",
  DB_NAME: "humanagi",
  DB_USER: "humanagi_ingest",
  DB_PASSWORD: DB_SECRET,
  TLS_DIR: "/etc/humanagi/tls",
  S3_ENDPOINT: "https://objectstore:9000",
  S3_BUCKET: "humanagi",
  S3_ACCESS_KEY: "access",
  S3_SECRET_KEY: S3_SECRET,
};

describe("loadConfig", () => {
  it("reads the required values and applies the defaults", () => {
    const c = loadConfig(BASE);
    expect(c.db).toMatchObject({
      host: "postgres",
      port: 5432,
      caFile: "/etc/humanagi/tls/ca.pem",
    });
    expect(c.tls).toEqual({
      cert: "/etc/humanagi/tls/robot-server.pem",
      key: "/etc/humanagi/tls/robot-server.key",
      ca: "/etc/humanagi/tls/robot-chain.pem",
    });
    expect(c.storage).toEqual({
      endpoint: "https://objectstore:9000",
      bucket: "humanagi",
      accessKey: "access",
      secretKey: S3_SECRET,
      caFile: "/etc/humanagi/tls/ca.pem",
    });
    expect(c).toMatchObject({
      listenPort: 8444,
      maxFileBytes: 2 * 1024 ** 3,
      sweepIntervalS: 600,
      stagingIdleS: 86_400,
      orphanGraceS: 3_600,
      testHooks: false,
      faultFile: undefined,
      logLevel: "info",
    });
  });

  it("reads the fault file only with the test hooks on", () => {
    expect(loadConfig({ ...BASE, INGEST_FAULT_FILE: "/run/f" }).faultFile).toBeUndefined();
    const c = loadConfig({ ...BASE, INGEST_TEST_HOOKS: "1", INGEST_FAULT_FILE: "/run/f" });
    expect(c).toMatchObject({ testHooks: true, faultFile: "/run/f" });
  });

  it.each([
    "DB_HOST",
    "DB_NAME",
    "DB_USER",
    "DB_PASSWORD",
    "TLS_DIR",
    "S3_ENDPOINT",
    "S3_BUCKET",
    "S3_ACCESS_KEY",
    "S3_SECRET_KEY",
  ])("stops on a missing %s", (name) => {
    expect(() => loadConfig({ ...BASE, [name]: "" })).toThrow(ConfigError);
  });

  it.each([
    ["S3_ENDPOINT", "http://objectstore:9000"],
    ["INGEST_MAX_FILE_BYTES", "0"],
    ["INGEST_SWEEP_INTERVAL_S", "1.5"],
    ["INGEST_STAGING_IDLE_S", "-1"],
    ["DB_PORT", "70000"],
  ])("stops on %s=%s", (name, value) => {
    expect(() => loadConfig({ ...BASE, [name]: value })).toThrow(ConfigError);
  });

  it("never puts a secret in an error message", () => {
    const messages: string[] = [];
    const cases: Record<string, string>[] = [
      { ...BASE, S3_ENDPOINT: `http://${S3_SECRET}` },
      { ...BASE, DB_PORT: DB_SECRET },
      { ...BASE, INGEST_MAX_FILE_BYTES: S3_SECRET },
      { ...BASE, DB_HOST: "" },
    ];
    for (const env of cases) {
      try {
        loadConfig(env);
      } catch (err) {
        messages.push((err as Error).message);
      }
    }
    expect(messages).toHaveLength(cases.length);
    for (const m of messages) {
      expect(m).not.toContain(S3_SECRET);
      expect(m).not.toContain(DB_SECRET);
    }
  });
});
