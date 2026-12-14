/**
 * The OIDC exchange with Keycloak (F-04, Technical Plan §2): the authorization
 * URL the browser follows, the code exchange and the key fetch over the
 * internal URL, ID token verification, `acr` handling and the logout URL. A few
 * `fetch` calls through the TLS 1.3 agent; no OIDC client library.
 *
 * Endpoint paths are Keycloak's fixed ones under the realm. Discovery is not
 * read: requested from inside the network it names internal URLs (the
 * backchannel setting), and the browser needs the public authorization URL.
 */
import { createHash, randomBytes } from "node:crypto";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";
import { defaultFetch, type Fetch } from "../keycloak/admin-client.js";
import { CONSOLE_CLIENT, REALM } from "../keycloak/realm/spec.js";
import type { OrgClaim } from "./outcome.js";

/** Clock skew allowed on `auth_time` and on token times (§2 step 4). */
export const SKEW_S = 5;
/** The shortest wait between two key fetches after an unknown key ID. */
const KEY_REFRESH_MIN_MS = 30_000;

export interface OidcOptions {
  publicOrigin: string;
  /** e.g. https://keycloak:8443/auth */
  internalUrl: string;
  clientSecret: string;
  fetch?: Fetch;
}

export interface AuthorizationRequest {
  scope: string;
  state: string;
  nonce: string;
  verifier: string;
  /** Every request that starts a sign-in; not the immediate step-up (§3). */
  promptLogin: boolean;
  mfa: boolean;
  loginHint?: string;
}

export interface TokenSet {
  idToken: string;
}

/** The verified claims the API reads; the access token is never used or kept. */
export interface IdClaims {
  sub: string;
  sid: string;
  acr: string | null;
  amr: string[];
  authTime: number | null;
  orgs: OrgClaim[];
  name: string;
  preferredUsername: string | null;
  email: string | null;
}

export interface VerifyExpectations {
  clientId: string;
  nonce?: string;
  now: Date;
}

/** Keycloak could not be reached, or refused the call. */
export class IdpUnavailable extends Error {
  override name = "IdpUnavailable";
}

/** The ID token failed verification. */
export class TokenInvalid extends Error {
  override name = "TokenInvalid";
}

export const randomToken = (): string => randomBytes(32).toString("base64url");

export const pkceChallenge = (verifier: string): string =>
  createHash("sha256").update(verifier).digest("base64url");

/** `mfa` or `2` mean level 2 (§3); `acr` is authoritative. */
export const isLevel2 = (acr: string | null): boolean => acr === "mfa" || acr === "2";

/** Scopes by intent (§2). */
export function scopeFor(intent: "auto" | "tenant" | "platform", org: string | null): string {
  if (intent === "platform") return "openid";
  if (intent === "tenant") return `openid organization:${org ?? ""}`;
  return "openid organization";
}

/** Reads the organization claim: `{ alias: { id } }` (ID mapper on) or a list of aliases. */
export function readOrgClaim(claim: unknown): OrgClaim[] {
  if (Array.isArray(claim)) {
    return claim
      .filter((a): a is string => typeof a === "string")
      .map((alias) => ({ alias, id: null }));
  }
  if (typeof claim === "object" && claim !== null) {
    return Object.entries(claim as Record<string, unknown>).map(([alias, value]) => {
      const id = (value as { id?: unknown } | null)?.id;
      return { alias, id: typeof id === "string" ? id : null };
    });
  }
  return [];
}

export interface Oidc {
  readonly issuer: string;
  readonly redirectUri: string;
  authorizationUrl(req: AuthorizationRequest): string;
  /** Exchanges the authorization code; throws IdpUnavailable. */
  exchange(code: string, verifier: string): Promise<TokenSet>;
  /** Verifies an ID token; throws TokenInvalid, or IdpUnavailable when keys cannot be fetched. */
  verify(idToken: string, expect: VerifyExpectations): Promise<IdClaims>;
  /** Fetches the keys unless cached; throws IdpUnavailable (sign-in start answers 503). */
  ready(): Promise<void>;
  logoutUrl(): string;
}

export function createOidc(options: OidcOptions): Oidc {
  const fetchImpl = options.fetch ?? defaultFetch;
  const issuer = `${options.publicOrigin}/auth/realms/${REALM}`;
  const internal = `${options.internalUrl}/realms/${REALM}/protocol/openid-connect`;
  const redirectUri = `${options.publicOrigin}/v1/auth/callback`;
  let keys: ReturnType<typeof createLocalJWKSet> | undefined;
  let keysAt = 0;

  async function fetchKeys(): Promise<void> {
    let body: string;
    try {
      const res = await fetchImpl(`${internal}/certs`, { method: "GET", headers: {} });
      if (res.status !== 200) throw new IdpUnavailable(`keys: status ${res.status}`);
      body = await res.text();
    } catch (err) {
      if (err instanceof IdpUnavailable) throw err;
      throw new IdpUnavailable("keys: no answer", { cause: err });
    }
    try {
      keys = createLocalJWKSet(JSON.parse(body) as JSONWebKeySet);
    } catch (err) {
      throw new IdpUnavailable("keys: unreadable answer", { cause: err });
    }
    keysAt = Date.now();
  }

  async function verifyWith(idToken: string, expect: VerifyExpectations): Promise<JWTPayload> {
    if (keys === undefined) await fetchKeys();
    const opts = {
      issuer,
      audience: expect.clientId,
      algorithms: ["RS256", "ES256", "PS256"],
      currentDate: expect.now,
      clockTolerance: SKEW_S,
      requiredClaims: ["sub", "exp", "iat"],
    };
    try {
      return (await jwtVerify(idToken, keys!, opts)).payload;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ERR_JWKS_NO_MATCHING_KEY" && Date.now() - keysAt > KEY_REFRESH_MIN_MS) {
        await fetchKeys();
        try {
          return (await jwtVerify(idToken, keys!, opts)).payload;
        } catch (retryErr) {
          throw new TokenInvalid("ID token rejected", { cause: retryErr });
        }
      }
      throw new TokenInvalid("ID token rejected", { cause: err });
    }
  }

  return {
    issuer,
    redirectUri,
    authorizationUrl(req) {
      const params = new URLSearchParams({
        client_id: CONSOLE_CLIENT,
        response_type: "code",
        response_mode: "form_post",
        redirect_uri: redirectUri,
        scope: req.scope,
        state: req.state,
        nonce: req.nonce,
        code_challenge: pkceChallenge(req.verifier),
        code_challenge_method: "S256",
      });
      if (req.promptLogin) params.set("prompt", "login");
      if (req.mfa) params.set("acr_values", "mfa");
      if (req.loginHint !== undefined && req.loginHint !== "")
        params.set("login_hint", req.loginHint);
      return `${issuer}/protocol/openid-connect/auth?${params.toString()}`;
    },

    async exchange(code, verifier) {
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: CONSOLE_CLIENT,
        client_secret: options.clientSecret,
        code_verifier: verifier,
      }).toString();
      let status: number;
      let text: string;
      try {
        const res = await fetchImpl(`${internal}/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body,
        });
        status = res.status;
        text = await res.text();
      } catch (err) {
        throw new IdpUnavailable("token: no answer", { cause: err });
      }
      // The body is never logged: it holds tokens, or Keycloak's error.
      if (status !== 200) throw new IdpUnavailable(`token: status ${status}`);
      let idToken: unknown;
      try {
        idToken = (JSON.parse(text) as { id_token?: unknown }).id_token;
      } catch (err) {
        throw new IdpUnavailable("token: unreadable answer", { cause: err });
      }
      if (typeof idToken !== "string") throw new IdpUnavailable("token: no ID token");
      return { idToken };
    },

    async verify(idToken, expect) {
      const p = await verifyWith(idToken, expect);
      // azp names the client the token was issued to; with one audience it must match.
      if (p["azp"] !== undefined && p["azp"] !== expect.clientId) {
        throw new TokenInvalid("ID token azp mismatch");
      }
      if (expect.nonce !== undefined && p["nonce"] !== expect.nonce) {
        throw new TokenInvalid("ID token nonce mismatch");
      }
      const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
      const sid = str(p["sid"]);
      if (sid === null) throw new TokenInvalid("ID token without sid");
      const preferredUsername = str(p["preferred_username"]);
      return {
        sub: p.sub!,
        sid,
        acr: str(p["acr"]),
        amr: Array.isArray(p["amr"])
          ? p["amr"].filter((a): a is string => typeof a === "string")
          : [],
        authTime: typeof p["auth_time"] === "number" ? p["auth_time"] : null,
        orgs: readOrgClaim(p["organization"]),
        name: str(p["name"]) ?? preferredUsername ?? p.sub!,
        preferredUsername,
        email: str(p["email"]),
      };
    },

    async ready() {
      if (keys === undefined) await fetchKeys();
    },

    logoutUrl() {
      const params = new URLSearchParams({
        client_id: CONSOLE_CLIENT,
        post_logout_redirect_uri: `${options.publicOrigin}/signed-out`,
      });
      return `${issuer}/protocol/openid-connect/logout?${params.toString()}`;
    },
  };
}
