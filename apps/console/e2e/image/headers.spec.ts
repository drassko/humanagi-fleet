/**
 * Headers, compression, HTTP/2 and caching of the Nginx image, exactly as
 * specified (F-02, Technical Plan §7; plan item 64).
 */
import { answerMe, expect, test } from "../support/me";

const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy":
    "camera=(), microphone=(), geolocation=(), usb=(), serial=(), bluetooth=(), payment=()",
  "cross-origin-opener-policy": "same-origin",
};

function expectSecurityHeaders(headers: Record<string, string>) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(headers[name], name).toBe(value);
  }
  // HSTS waits for platform-issued certificates (F-29).
  expect(headers["strict-transport-security"]).toBeUndefined();
}

async function firstAsset(request: import("@playwright/test").APIRequestContext) {
  const html = await (await request.get("/")).text();
  const match = /\/assets\/[^"]+\.js/.exec(html);
  if (match === null) throw new Error("no script asset in index.html");
  return match[0];
}

test("the entry points: security headers and no-cache", async ({ request }) => {
  for (const path of ["/", "/index.html", "/theme-init.js", "/sites/deep/link"]) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(200);
    expectSecurityHeaders(response.headers());
    expect(response.headers()["cache-control"], path).toBe("no-cache");
  }
  const deep = await request.get("/sites/deep/link");
  expect(deep.headers()["content-type"]).toContain("text/html");
});

test("an asset: immutable, gzip-compressed, with the security headers", async ({ request }) => {
  const asset = await firstAsset(request);
  const response = await request.get(asset, { headers: { "Accept-Encoding": "gzip" } });
  expect(response.status()).toBe(200);
  expectSecurityHeaders(response.headers());
  expect(response.headers()["cache-control"]).toBe("public, max-age=31536000, immutable");
  expect(response.headers()["content-encoding"]).toBe("gzip");
});

test("the stable files for Keycloak's pages: 5-minute cache, CSS and script (F-04)", async ({
  request,
}) => {
  for (const [path, type] of [
    ["/assets-stable/keycloak-theme.css", "text/css"],
    ["/assets-stable/theme-init.js", "javascript"],
  ] as const) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(200);
    expectSecurityHeaders(response.headers());
    expect(response.headers()["cache-control"], path).toBe("public, max-age=300");
    expect(response.headers()["content-type"], path).toContain(type);
  }
  const css = await (await request.get("/assets-stable/keycloak-theme.css")).text();
  expect(css).toContain("--bg-canvas");
  const missing = await request.get("/assets-stable/nothing.css");
  expect(missing.status()).toBe(404);
});

test("a missing asset is a 404, never index.html, and keeps the headers", async ({ request }) => {
  const response = await request.get("/assets/x.js");
  expect(response.status()).toBe(404);
  expectSecurityHeaders(response.headers());
  expect(await response.text()).not.toContain('<div id="root">');
});

test("the console is served over HTTP/2", async ({ page }) => {
  await answerMe(page, "tenant-admin");
  await page.goto("/");
  const protocol = await page.evaluate(
    () =>
      (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming)
        .nextHopProtocol,
  );
  expect(protocol).toBe("h2");
});

test("signed file links (F-12 §9): only GET or HEAD under humanagi/t/<uuid>/ reaches object storage", async ({
  request,
}) => {
  // Outside the tenant prefix: 404 at Nginx, never forwarded.
  for (const path of [
    "/files/",
    "/files/minio/health",
    "/files/humanagi/",
    "/files/humanagi/t/not-a-tenant/x",
    "/files/other-bucket/t/00000000-0000-4000-8000-000000000001/x",
  ]) {
    expect((await request.get(path)).status(), path).toBe(404);
  }
  // Writing methods are refused at Nginx.
  const file = "/files/humanagi/t/00000000-0000-4000-8000-000000000001/robots/x";
  expect((await request.post(file, { data: "x" })).status()).toBe(403);
  expect((await request.put(file, { data: "x" })).status()).toBe(403);
  expect((await request.delete(file)).status()).toBe(403);
});
