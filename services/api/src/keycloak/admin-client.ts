/**
 * A small Keycloak Admin API client for the realm script and provisioning
 * (F-04, Technical Plan §7–§8; plan item 7). HTTP goes through an undici Agent
 * pinned to TLS 1.3; the internal CA comes from NODE_EXTRA_CA_CERTS (ADR-0030).
 * Errors name the call and the status, never a request or response body, so a
 * credential call cannot leak a secret into a log.
 */
import { Agent, fetch as undiciFetch } from "undici";

export type Fetch = (url: string, init: RequestInitLike) => Promise<ResponseLike>;

export interface RequestInitLike {
  method: string;
  headers: Record<string, string>;
  body?: string;
  redirect?: "manual";
}

export interface ResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export const tlsAgent = new Agent({ connect: { minVersion: "TLSv1.3" } });

/** The default fetch: undici's, through the TLS 1.3 agent. */
export const defaultFetch: Fetch = (url, init) =>
  undiciFetch(url, { ...init, dispatcher: tlsAgent });

/** A failed Admin API call. `status` 0 means the request did not get an answer. */
export class KeycloakError extends Error {
  override name = "KeycloakError";
  constructor(
    readonly call: string,
    readonly status: number,
    options?: { cause?: unknown },
  ) {
    super(`Keycloak ${call} failed with status ${status}`, options);
  }
}

export interface AdminResponse<T> {
  status: number;
  body: T;
  /** The `Location` header of a 201, used to read a created object's ID. */
  location: string | null;
}

type TokenSource = () => Promise<string>;

/** Signs in to `realm` and returns a fresh access token on each call that needs one. */
export function passwordToken(
  baseUrl: string,
  realm: string,
  clientId: string,
  username: string,
  password: string,
  fetchImpl: Fetch = defaultFetch,
): TokenSource {
  return () =>
    tokenRequest(baseUrl, realm, fetchImpl, `password sign-in to ${realm}`, {
      grant_type: "password",
      client_id: clientId,
      username,
      password,
    });
}

export function clientCredentialsToken(
  baseUrl: string,
  realm: string,
  clientId: string,
  secret: string,
  fetchImpl: Fetch = defaultFetch,
): TokenSource {
  return () =>
    tokenRequest(baseUrl, realm, fetchImpl, `client sign-in ${clientId}`, {
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: secret,
    });
}

async function tokenRequest(
  baseUrl: string,
  realm: string,
  fetchImpl: Fetch,
  call: string,
  form: Record<string, string>,
): Promise<string> {
  let res: ResponseLike;
  try {
    res = await fetchImpl(
      `${baseUrl}/realms/${encodeURIComponent(realm)}/protocol/openid-connect/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(form).toString(),
      },
    );
  } catch (err) {
    throw new KeycloakError(call, 0, { cause: err });
  }
  const text = await res.text();
  if (res.status !== 200) throw new KeycloakError(call, res.status);
  const token = (JSON.parse(text) as { access_token?: unknown }).access_token;
  if (typeof token !== "string") throw new KeycloakError(call, res.status);
  return token;
}

/** Admin API calls under `${baseUrl}/admin/realms`, with a token from `tokens`. */
export class KeycloakAdmin {
  #token: string | undefined;
  #tokenAt = 0;

  constructor(
    readonly baseUrl: string,
    private readonly tokens: TokenSource,
    private readonly fetchImpl: Fetch = defaultFetch,
  ) {}

  async #bearer(refresh: boolean): Promise<string> {
    // Tokens last at least 60 s in Keycloak; refresh after 30 s or on a 401.
    if (refresh || this.#token === undefined || Date.now() - this.#tokenAt > 30_000) {
      this.#token = await this.tokens();
      this.#tokenAt = Date.now();
    }
    return this.#token;
  }

  /**
   * One call. `path` is relative to `/admin/realms` (for example `/humanagi/clients`).
   * `ok` lists the statuses that count as success; any other throws KeycloakError.
   */
  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    ok: readonly number[] = [200, 201, 204],
  ): Promise<AdminResponse<T>> {
    const call = `${method} ${path.split("?")[0] ?? path}`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.#bearer(attempt > 0);
      const init: RequestInitLike = {
        method,
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      };
      if (body !== undefined) {
        init.headers["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      let res: ResponseLike;
      try {
        res = await this.fetchImpl(`${this.baseUrl}/admin/realms${path}`, init);
      } catch (err) {
        throw new KeycloakError(call, 0, { cause: err });
      }
      const text = await res.text();
      if (res.status === 401 && attempt === 0) continue;
      if (!ok.includes(res.status)) throw new KeycloakError(call, res.status);
      return {
        status: res.status,
        body: (text === "" ? undefined : JSON.parse(text)) as T,
        location: res.headers.get("location"),
      };
    }
    throw new KeycloakError(call, 401);
  }

  get<T>(path: string, ok?: readonly number[]): Promise<AdminResponse<T>> {
    return this.request<T>("GET", path, undefined, ok);
  }
  put(path: string, body: unknown): Promise<AdminResponse<unknown>> {
    return this.request("PUT", path, body);
  }
  post<T = unknown>(
    path: string,
    body?: unknown,
    ok?: readonly number[],
  ): Promise<AdminResponse<T>> {
    return this.request<T>("POST", path, body, ok);
  }
  delete(path: string, body?: unknown, ok?: readonly number[]): Promise<AdminResponse<unknown>> {
    return this.request("DELETE", path, body, ok);
  }
}

/** The ID at the end of a 201's Location header. */
export function createdId(res: AdminResponse<unknown>): string {
  const id = res.location?.split("/").pop();
  if (!id) throw new Error("Keycloak returned no Location for a created object");
  return id;
}
