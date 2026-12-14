import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchMe, MeLoadError } from "./me";

const ME = {
  person: { id: "p1", name: "Tara Admin", email: "tara@example.test" },
  platform: { roles: [] },
  tenant: {
    id: "t1",
    name: "Tenant A",
    alias: "tenant-a",
    grants: [{ role: "tenant_admin", siteId: null }],
  },
  settings: null,
};

function respond(body: unknown, init: ResponseInit = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(new Response(typeof body === "string" ? body : JSON.stringify(body), init)),
    ),
  );
}

async function loadError(): Promise<MeLoadError> {
  try {
    await fetchMe();
  } catch (error) {
    expect(error).toBeInstanceOf(MeLoadError);
    return error as MeLoadError;
  }
  throw new Error("fetchMe resolved");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchMe", () => {
  it("returns the parsed person, ignoring an extra field and an unknown role", async () => {
    respond({
      ...ME,
      settings: { theme: "light" },
      tenant: { ...ME.tenant, grants: [...ME.tenant.grants, { role: "auditor", siteId: null }] },
    });
    await expect(fetchMe()).resolves.toEqual(ME);
  });

  it("treats a network failure as transient, with no request ID", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))),
    );
    const error = await loadError();
    expect(error.transient).toBe(true);
    expect(error.requestId).toBeUndefined();
    expect(error.status).toBeUndefined();
  });

  it.each([502, 503, 504])("treats %i as transient", async (status) => {
    respond({ title: "API unavailable", request_id: "req-1" }, { status });
    const error = await loadError();
    expect(error).toMatchObject({
      transient: true,
      status,
      requestId: "req-1",
      title: "API unavailable",
    });
  });

  it("treats other statuses as not transient and prefers the X-Request-Id header", async () => {
    respond(
      { title: "Forbidden", request_id: "from-body" },
      { status: 403, headers: { "X-Request-Id": "from-header" } },
    );
    expect(await loadError()).toMatchObject({
      transient: false,
      status: 403,
      requestId: "from-header",
    });
  });

  it("rejects a body the console cannot use, as not transient", async () => {
    respond({ platform: { roles: [] }, tenant: null });
    expect(await loadError()).toMatchObject({
      transient: false,
      title: "The server sent an unexpected response.",
    });
  });

  it("rejects a body that is not JSON", async () => {
    respond("<html>proxy error</html>", { status: 200 });
    expect((await loadError()).transient).toBe(false);
  });
});
