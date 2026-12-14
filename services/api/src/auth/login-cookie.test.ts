import { describe, expect, it } from "vitest";
import { LOGIN_TTL_S, openLogin, sealLogin, type LoginState } from "./login-cookie.js";

const KEY = Buffer.alloc(32, 1);
const NOW = new Date("2026-12-14T10:00:00Z");
const STATE: LoginState = {
  state: "s",
  nonce: "n",
  verifier: "v",
  intent: "tenant",
  org: "plant",
  returnTo: "/fleet",
  scope: "openid organization:plant",
  startedAt: NOW.getTime() / 1000,
  mfaRequested: false,
  stepUpOf: null,
};

describe("the login cookie (§1)", () => {
  it("opens what it sealed", async () => {
    const token = await sealLogin(STATE, KEY, NOW);
    expect(await openLogin(token, KEY, NOW)).toEqual(STATE);
    const stepUp = { ...STATE, stepUpOf: { personId: "p", orgAlias: "plant" } };
    expect(await openLogin(await sealLogin(stepUp, KEY, NOW), KEY, NOW)).toEqual(stepUp);
  });

  it("is not readable without the key: no state, nonce or verifier in clear text", async () => {
    const token = await sealLogin({ ...STATE, verifier: "secret-verifier" }, KEY, NOW);
    const decoded = token
      .split(".")
      .map((p) => Buffer.from(p, "base64url").toString("latin1"))
      .join("");
    expect(decoded).not.toContain("secret-verifier");
  });

  it("refuses a tampered token, another key, and an expired one", async () => {
    const token = await sealLogin(STATE, KEY, NOW);
    const parts = token.split(".");
    const ct = Buffer.from(parts[3] ?? "", "base64url");
    ct[0] = (ct[0] ?? 0) ^ 1;
    parts[3] = ct.toString("base64url");
    expect(await openLogin(parts.join("."), KEY, NOW)).toBeNull();
    expect(await openLogin(token, Buffer.alloc(32, 2), NOW)).toBeNull();
    const later = new Date(NOW.getTime() + (LOGIN_TTL_S + 1) * 1000);
    expect(await openLogin(token, KEY, later)).toBeNull();
    expect(await openLogin(undefined, KEY, NOW)).toBeNull();
    expect(await openLogin("not-a-jwe", KEY, NOW)).toBeNull();
  });
});
