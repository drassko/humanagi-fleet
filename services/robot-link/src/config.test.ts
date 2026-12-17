import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config.js";

const BASE = {
  DB_HOST: "postgres",
  DB_NAME: "humanagi",
  DB_USER: "humanagi_robot_link",
  DB_PASSWORD: "x",
  TLS_DIR: "/etc/humanagi/tls",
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
    expect(c).toMatchObject({
      listenPort: 8443,
      poseEventHz: 1,
      poseNotifyBudget: 400,
      logLevel: "info",
    });
  });

  it.each(["DB_HOST", "DB_NAME", "DB_USER", "DB_PASSWORD", "TLS_DIR"])(
    "stops on a missing %s",
    (name) => {
      expect(() => loadConfig({ ...BASE, [name]: "" })).toThrow(ConfigError);
    },
  );

  it.each([
    ["ROBOT_POSE_EVENT_HZ", "6"],
    ["ROBOT_POSE_EVENT_HZ", "0"],
    ["ROBOT_POSE_NOTIFY_BUDGET", "401"],
    ["ROBOT_POSE_NOTIFY_BUDGET", "1.5"],
    ["DB_PORT", "70000"],
  ])("stops on %s=%s", (name, value) => {
    expect(() => loadConfig({ ...BASE, [name]: value })).toThrow(ConfigError);
  });
});
