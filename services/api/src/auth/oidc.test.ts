import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Fetch } from "../keycloak/admin-client.js";
import {
  createOidc,
  IdpUnavailable,
  isLevel2,
  pkceChallenge,
  readOrgClaim,
  scopeFor,
  TokenInvalid,
} from "./oidc.js";

const ORIGIN = "https://console.example.test";
const ISSUER = `${ORIGIN}/auth/realms/humanagi`;
const INTERNAL = "https://keycloak:8443/auth";
const NOW = new Date("2026-12-14T10:00:00Z");
const NOW_S = NOW.getTime() / 1000;

let keyA: { privateKey: CryptoKey; jwk: JWK };
let keyB: { privateKey: CryptoKey; jwk: JWK };

async function makeKey(kid: string) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  return { privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" } };
}

beforeAll(async () => {
  keyA = await makeKey("a");
  keyB = await makeKey("b");
});

afterEach(() => {
  vi.useRealTimers();
});

function sign(claims: Record<string, unknown>, key = keyA, kid = "a") {
  return new SignJWT({
    sid: "kc-sid",
    nonce: "n-1",
    azp: "humanagi-console",
    auth_time: NOW_S - 2,
    acr: "1",
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid })
    .setIssuer(ISSUER)
    .setAudience("humanagi-console")
    .setSubject("subject-1")
    .setIssuedAt(NOW_S - 2)
    .setExpirationTime(NOW_S + 300)
    .sign(key.privateKey);
}

function fakeKeycloak(opts: {
  keys?: () => JWK[];
  token?: { status: number; body: string } | Error;
}) {
  const calls: { url: string; body?: string }[] = [];
  const fetch: Fetch = (url, init) => {
    calls.push({ url, ...(init.body === undefined ? {} : { body: init.body }) });
    const answer = (status: number, body: string) =>
      Promise.resolve({ status, headers: { get: () => null }, text: () => Promise.resolve(body) });
    if (url.endsWith("/certs")) {
      const keys = opts.keys?.();
      return keys === undefined
        ? Promise.reject(new Error("ECONNREFUSED"))
        : answer(200, JSON.stringify({ keys }));
    }
    if (url.endsWith("/token")) {
      const t = opts.token;
      if (t === undefined || t instanceof Error) return Promise.reject(t ?? new Error("down"));
      return answer(t.status, t.body);
    }
    return answer(404, "");
  };
  const oidc = createOidc({
    publicOrigin: ORIGIN,
    internalUrl: INTERNAL,
    clientSecret: "s3",
    fetch,
  });
  return { oidc, calls };
}

const expect1 = { clientId: "humanagi-console", nonce: "n-1", now: NOW };

describe("the authorization URL (§2, §3)", () => {
  const { oidc } = fakeKeycloak({});

  it("starts a sign-in with prompt=login, form_post and PKCE on the public issuer", () => {
    const url = new URL(
      oidc.authorizationUrl({
        scope: "openid organization",
        state: "st",
        nonce: "no",
        verifier: "ver",
        promptLogin: true,
        mfa: false,
      }),
    );
    expect(`${url.origin}${url.pathname}`).toBe(`${ISSUER}/protocol/openid-connect/auth`);
    const p = url.searchParams;
    expect(Object.fromEntries(p)).toEqual({
      client_id: "humanagi-console",
      response_type: "code",
      response_mode: "form_post",
      redirect_uri: `${ORIGIN}/v1/auth/callback`,
      scope: "openid organization",
      state: "st",
      nonce: "no",
      code_challenge: pkceChallenge("ver"),
      code_challenge_method: "S256",
      prompt: "login",
    });
  });

  it("asks for the second factor, and the step-up leg drops prompt=login and hints the person", () => {
    const p = new URL(
      oidc.authorizationUrl({
        scope: "openid",
        state: "st",
        nonce: "no",
        verifier: "ver",
        promptLogin: false,
        mfa: true,
        loginHint: "tara@example.test",
      }),
    ).searchParams;
    expect(p.get("acr_values")).toBe("mfa");
    expect(p.has("prompt")).toBe(false);
    expect(p.get("login_hint")).toBe("tara@example.test");
  });

  it("scopes by intent", () => {
    expect(scopeFor("auto", null)).toBe("openid organization");
    expect(scopeFor("tenant", "plant")).toBe("openid organization:plant");
    expect(scopeFor("platform", null)).toBe("openid");
  });

  it("logs out through Keycloak's public logout URL without an ID token", () => {
    const url = new URL(oidc.logoutUrl());
    expect(`${url.origin}${url.pathname}`).toBe(`${ISSUER}/protocol/openid-connect/logout`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "humanagi-console",
      post_logout_redirect_uri: `${ORIGIN}/signed-out`,
    });
  });
});

describe("acr and the organization claim (§3)", () => {
  it("treats mfa and 2 as level 2, and nothing else", () => {
    expect(isLevel2("mfa")).toBe(true);
    expect(isLevel2("2")).toBe(true);
    expect(isLevel2("1")).toBe(false);
    expect(isLevel2("pwd")).toBe(false);
    expect(isLevel2(null)).toBe(false);
  });

  it("reads the claim with IDs, a list of aliases, and nothing", () => {
    expect(readOrgClaim({ plant: { id: "o-1" } })).toEqual([{ alias: "plant", id: "o-1" }]);
    expect(readOrgClaim(["plant"])).toEqual([{ alias: "plant", id: null }]);
    expect(readOrgClaim(undefined)).toEqual([]);
    expect(readOrgClaim("plant")).toEqual([]);
  });
});

describe("ID token verification (§2 step 4)", () => {
  it("returns the claims of a valid token", async () => {
    const { oidc } = fakeKeycloak({ keys: () => [keyA.jwk] });
    const claims = await oidc.verify(
      await sign({
        acr: "mfa",
        amr: ["pwd", "otp"],
        organization: { plant: { id: "o-1" } },
        preferred_username: "tara@example.test",
        email: "tara@example.test",
      }),
      expect1,
    );
    expect(claims).toEqual({
      sub: "subject-1",
      sid: "kc-sid",
      acr: "mfa",
      amr: ["pwd", "otp"],
      authTime: NOW_S - 2,
      orgs: [{ alias: "plant", id: "o-1" }],
      // No `name` claim: the username stands in (§9).
      name: "tara@example.test",
      preferredUsername: "tara@example.test",
      email: "tara@example.test",
    });
  });

  it("accepts a token without a nonce check when none is expected (test tokens)", async () => {
    const { oidc } = fakeKeycloak({ keys: () => [keyA.jwk] });
    const token = await sign({ nonce: undefined });
    await expect(
      oidc.verify(token, { clientId: "humanagi-console", now: NOW }),
    ).resolves.toMatchObject({
      email: null,
    });
  });

  it.each<[string, () => Promise<string>]>([
    ["another nonce", () => sign({ nonce: "n-2" })],
    ["another azp", () => sign({ azp: "humanagi-test" })],
    ["no sid", () => sign({ sid: undefined })],
    [
      "another issuer",
      () =>
        new SignJWT({ sid: "s", nonce: "n-1" })
          .setProtectedHeader({ alg: "RS256", kid: "a" })
          .setIssuer("https://keycloak:8443/auth/realms/humanagi")
          .setAudience("humanagi-console")
          .setSubject("subject-1")
          .setIssuedAt(NOW_S)
          .setExpirationTime(NOW_S + 300)
          .sign(keyA.privateKey),
    ],
    [
      "another audience",
      () =>
        new SignJWT({ sid: "s", nonce: "n-1" })
          .setProtectedHeader({ alg: "RS256", kid: "a" })
          .setIssuer(ISSUER)
          .setAudience("humanagi-provisioner")
          .setSubject("subject-1")
          .setIssuedAt(NOW_S)
          .setExpirationTime(NOW_S + 300)
          .sign(keyA.privateKey),
    ],
    [
      "an expired token",
      () =>
        new SignJWT({ sid: "s", nonce: "n-1" })
          .setProtectedHeader({ alg: "RS256", kid: "a" })
          .setIssuer(ISSUER)
          .setAudience("humanagi-console")
          .setSubject("subject-1")
          .setIssuedAt(NOW_S - 600)
          .setExpirationTime(NOW_S - 60)
          .sign(keyA.privateKey),
    ],
    ["a token signed by an unknown key", () => sign({}, keyB, "b")],
    ["a token signed by another key under a known ID", () => sign({}, keyB, "a")],
  ])("refuses %s", async (_name, token) => {
    const { oidc } = fakeKeycloak({ keys: () => [keyA.jwk] });
    await expect(oidc.verify(await token(), expect1)).rejects.toBeInstanceOf(TokenInvalid);
  });

  it("fetches the keys again for an unknown key ID, at most every 30 s", async () => {
    let keys = [keyA.jwk];
    const { oidc, calls } = fakeKeycloak({ keys: () => keys });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    await oidc.ready();
    keys = [keyA.jwk, keyB.jwk];
    // Within 30 s of the last fetch: not fetched again.
    await expect(oidc.verify(await sign({}, keyB, "b"), expect1)).rejects.toBeInstanceOf(
      TokenInvalid,
    );
    vi.setSystemTime(new Date(NOW.getTime() + 31_000));
    await expect(oidc.verify(await sign({}, keyB, "b"), expect1)).resolves.toMatchObject({
      sid: "kc-sid",
    });
    expect(calls.filter((c) => c.url.endsWith("/certs"))).toHaveLength(2);
  });

  it("reports Keycloak unreachable when the keys cannot be fetched", async () => {
    const { oidc } = fakeKeycloak({});
    await expect(oidc.ready()).rejects.toBeInstanceOf(IdpUnavailable);
    await expect(oidc.verify(await sign({}), expect1)).rejects.toBeInstanceOf(IdpUnavailable);
  });
});

describe("the code exchange (§2 step 3)", () => {
  it("posts the code, the verifier and the secret to the internal token endpoint", async () => {
    const { oidc, calls } = fakeKeycloak({
      token: { status: 200, body: JSON.stringify({ id_token: "id.tok.en", access_token: "x" }) },
    });
    expect(await oidc.exchange("the-code", "the-verifier")).toEqual({ idToken: "id.tok.en" });
    expect(calls[0]?.url).toBe(`${INTERNAL}/realms/humanagi/protocol/openid-connect/token`);
    expect(Object.fromEntries(new URLSearchParams(calls[0]?.body))).toEqual({
      grant_type: "authorization_code",
      code: "the-code",
      redirect_uri: `${ORIGIN}/v1/auth/callback`,
      client_id: "humanagi-console",
      client_secret: "s3",
      code_verifier: "the-verifier",
    });
  });

  it.each([
    ["a refused code", { status: 400, body: '{"error":"invalid_grant"}' }],
    ["an answer without an ID token", { status: 200, body: "{}" }],
    ["an answer that is not JSON", { status: 200, body: "<html>" }],
    ["no answer", new Error("ECONNREFUSED")],
  ])("reports Keycloak unavailable for %s", async (_name, token) => {
    const { oidc } = fakeKeycloak({ token });
    await expect(oidc.exchange("c", "v")).rejects.toBeInstanceOf(IdpUnavailable);
  });
});
