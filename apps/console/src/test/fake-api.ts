// Synthetic test data: not real people or sites (CLAUDE.md §5.2).
/**
 * A stubbed API for the F-31 page tests: answers by "METHOD path" (query
 * string ignored), records every call, and answers 404 problem+json otherwise.
 */
import { vi } from "vitest";

export type Handler = (body: unknown, url: URL) => { status?: number; body?: unknown };

export function stubApi(routes: Record<string, Handler>) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const spy = vi.spyOn(window, "fetch").mockImplementation((input, init) => {
    const href = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    const url = new URL(href, window.location.origin);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, path: url.pathname, body });
    const handler = routes[`${method} ${url.pathname}`];
    const answer = handler?.(body, url) ?? {
      status: 404,
      body: { type: "urn:humanagi:problem:not-found", title: "Not found", status: 404 },
    };
    const status = answer.status ?? 200;
    const problem = status >= 400;
    return Promise.resolve(
      new Response(status === 204 ? null : JSON.stringify("body" in answer ? answer.body : {}), {
        status,
        headers: { "content-type": problem ? "application/problem+json" : "application/json" },
      }),
    );
  });
  return { calls, spy };
}

export const problem = (slug: string, status: number) => ({
  status,
  body: { type: `urn:humanagi:problem:${slug}`, title: slug, status, request_id: "req-1" },
});
