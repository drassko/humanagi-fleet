import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFetch, contextOf, navigation, readLoaded, setLoaded, signInUrl } from "./api";

const TENANT = { authority: "tenant", tenantId: "t-1", alias: "plant" } as const;

afterEach(() => {
  setLoaded(null);
  vi.restoreAllMocks();
});

function stubFetch(response: Response) {
  return vi.spyOn(window, "fetch").mockResolvedValue(response);
}

const problem = (status: number, type: string) =>
  new Response(JSON.stringify({ type, status }), {
    status,
    headers: { "content-type": "application/problem+json" },
  });

describe("apiFetch (F-04 §10)", () => {
  it("sends no context before /v1/me has loaded, then the loaded one", async () => {
    const fetchSpy = stubFetch(new Response("{}"));
    await apiFetch("/v1/me");
    expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).has("X-HF-Context")).toBe(false);
    setLoaded(TENANT);
    await apiFetch("/v1/x", {}, { background: true });
    const headers = new Headers(fetchSpy.mock.calls[1]?.[1]?.headers);
    expect(headers.get("X-HF-Context")).toBe("tenant:t-1");
    expect(headers.get("X-HF-Background")).toBe("1");
    expect(fetchSpy.mock.calls[1]?.[1]?.credentials).toBe("same-origin");
  });

  it("reloads the tab on session-changed", async () => {
    const reload = vi.spyOn(navigation, "reload").mockImplementation(() => undefined);
    stubFetch(problem(409, "urn:humanagi:problem:session-changed"));
    await apiFetch("/v1/x");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("sends the browser to sign in with the second factor on step-up-required", async () => {
    const assign = vi.spyOn(navigation, "assign").mockImplementation(() => undefined);
    setLoaded(TENANT);
    stubFetch(problem(403, "urn:humanagi:problem:step-up-required"));
    await apiFetch("/v1/x");
    const url = new URL(assign.mock.calls[0]?.[0] ?? "", "https://x.test");
    expect(url.searchParams.get("intent")).toBe("tenant");
    expect(url.searchParams.get("org")).toBe("plant");
    expect(url.searchParams.get("step_up")).toBe("1");
  });

  it("leaves other 403s and 409s to the caller", async () => {
    const reload = vi.spyOn(navigation, "reload").mockImplementation(() => undefined);
    const assign = vi.spyOn(navigation, "assign").mockImplementation(() => undefined);
    stubFetch(problem(403, "urn:humanagi:problem:forbidden"));
    expect((await apiFetch("/v1/x")).status).toBe(403);
    expect(reload).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });
});

describe("sign-in links (F-04 §2, §10)", () => {
  const params = (url: string) => Object.fromEntries(new URL(url, "https://x.test").searchParams);

  it("signs in to what the tab loaded, or auto when nothing is", () => {
    expect(params(signInUrl({ loaded: null, returnTo: "/a" }))).toEqual({
      intent: "auto",
      return_to: "/a",
    });
    expect(params(signInUrl({ loaded: TENANT, returnTo: "/a" }))).toEqual({
      intent: "tenant",
      org: "plant",
      return_to: "/a",
    });
    expect(params(signInUrl({ loaded: { authority: "platform" }, returnTo: "/" }))).toEqual({
      intent: "platform",
      return_to: "/",
    });
    expect(
      params(signInUrl({ loaded: TENANT, platform: true, stepUp: true, returnTo: "/" })),
    ).toEqual({
      intent: "platform",
      step_up: "1",
      return_to: "/",
    });
  });

  it("keeps the loaded authority for this tab across a reload", () => {
    setLoaded(TENANT);
    expect(readLoaded()).toEqual(TENANT);
    expect(contextOf(readLoaded())).toBe("tenant:t-1");
    setLoaded(null);
    expect(readLoaded()).toBeNull();
  });
});
