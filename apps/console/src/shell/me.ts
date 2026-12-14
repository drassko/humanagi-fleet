/**
 * Loading `GET /v1/me` (F-02, Technical Plan §2; F-04 §10). The source calls
 * the API in every build, dev included; tests answer the request themselves.
 * A 401 means no session: the router shows the signed-out view.
 */
import { parseMeClient, type MeResponse } from "@humanagi/shared/access";
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type Loaded } from "./api";

/** `background`: the periodic refresh, which is not user activity (F-04 §1). */
export type MeSource = (options?: { background?: boolean }) => Promise<MeResponse>;

/** What a `/v1/me` answer loads into this tab (its `X-HF-Context`). */
export function loadedOf(me: MeResponse): Loaded | null {
  if (me.platform.roles.includes("super_admin")) return { authority: "platform" };
  if (me.tenant !== null) {
    return { authority: "tenant", tenantId: me.tenant.id, alias: me.tenant.alias };
  }
  return null;
}

/** Why `/v1/me` could not be loaded. `transient` errors retry by themselves. */
export class MeLoadError extends Error {
  readonly status: number | undefined;
  readonly transient: boolean;
  readonly requestId: string | undefined;
  readonly title: string;

  constructor(init: { title: string; transient: boolean; status?: number; requestId?: string }) {
    super(init.title);
    this.name = "MeLoadError";
    this.title = init.title;
    this.transient = init.transient;
    this.status = init.status;
    this.requestId = init.requestId;
  }
}

const TRANSIENT_STATUS = new Set([502, 503, 504]);

async function problemOf(response: Response): Promise<{ title?: string; requestId?: string }> {
  try {
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) return {};
    const { title, request_id: requestId } = body as Record<string, unknown>;
    return {
      ...(typeof title === "string" ? { title } : {}),
      ...(typeof requestId === "string" ? { requestId } : {}),
    };
  } catch {
    return {};
  }
}

export const fetchMe: MeSource = async (options = {}) => {
  let response: Response;
  try {
    response = await apiFetch("/v1/me", {}, options);
  } catch {
    throw new MeLoadError({ title: "The console could not reach the server.", transient: true });
  }
  if (!response.ok) {
    const problem = await problemOf(response);
    const requestId = response.headers.get("X-Request-Id") ?? problem.requestId;
    throw new MeLoadError({
      title: problem.title ?? `The server answered ${response.status}.`,
      transient: TRANSIENT_STATUS.has(response.status),
      status: response.status,
      ...(requestId === undefined || requestId === null ? {} : { requestId }),
    });
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const me = parseMeClient(body);
  if (me === null) {
    throw new MeLoadError({
      title: "The server sent an unexpected response.",
      transient: false,
      status: response.status,
    });
  }
  return me;
};

/** `me` is loaded once per page, refreshed every 5 minutes (also behind a screensaver). */
export function meQueryOptions(source: MeSource) {
  return queryOptions({
    queryKey: ["me"],
    // A refetch of loaded data is the periodic refresh: a background request.
    queryFn: ({ client }) => source({ background: client.getQueryData(["me"]) !== undefined }),
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: 300_000,
    refetchIntervalInBackground: true,
    staleTime: 300_000,
  });
}
