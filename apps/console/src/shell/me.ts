/**
 * Loading `GET /v1/me` (F-02, Technical Plan §2). The production source calls
 * the API; a dev build swaps in the dev persona source, and tests answer the
 * request themselves.
 */
import { parseMeClient, type MeResponse } from "@humanagi/shared/access";
import { queryOptions } from "@tanstack/react-query";

export type MeSource = () => Promise<MeResponse>;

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

export const fetchMe: MeSource = async () => {
  let response: Response;
  try {
    response = await fetch("/v1/me", { credentials: "same-origin" });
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
    queryFn: source,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: 300_000,
    refetchIntervalInBackground: true,
    staleTime: 300_000,
  });
}
