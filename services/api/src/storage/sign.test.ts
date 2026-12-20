// The signed links of F-12 §9: same-origin under /files/, SigV4 with the
// response headers, a 5-minute expiry, and no connection to object storage
// (the injected request handler fails the test if anything is sent).
import { describe, expect, it } from "vitest";
import { SIGNED_LINK_TTL_S } from "@humanagi/shared/files";
import { fileSigner } from "./sign.js";

const CONFIG = {
  endpoint: "https://objectstore:9000",
  bucket: "humanagi",
  accessKey: "access-synthetic",
  secretKey: "secret-synthetic",
};
const KEY =
  "t/00000000-0000-4000-8000-0000000000a1/robots/00000000-0000-4000-8000-0000000000b1/runs/00000000-0000-4000-8000-0000000000c1/raw/00000000-0000-4000-8000-0000000000d1";

const refuse = {
  handle: () => Promise.reject(new Error("the signer must not connect")),
  updateHttpClientConfig: () => undefined,
  httpHandlerConfigs: () => ({}),
};

function params(link: string): URLSearchParams {
  return new URL(link, "https://console.example").searchParams;
}

describe("fileSigner", () => {
  it("returns a same-origin /files/ link, signed for 5 minutes, for an inline image", async () => {
    const at = new Date("2026-12-19T10:00:00Z");
    const signer = fileSigner(CONFIG, { now: () => at, requestHandler: refuse as never });
    const link = await signer.sign(KEY, "image/jpeg");
    expect(link.startsWith(`/files/humanagi/${KEY}?`)).toBe(true);
    const p = params(link);
    expect(p.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(p.get("X-Amz-Expires")).toBe(String(SIGNED_LINK_TTL_S));
    expect(p.get("X-Amz-Date")).toBe("20261219T100000Z");
    expect(p.get("X-Amz-Credential")).toMatch(
      /^access-synthetic\/20261219\/us-east-1\/s3\/aws4_request$/,
    );
    expect(p.get("X-Amz-SignedHeaders")).toBe("host");
    expect(p.get("response-content-type")).toBe("image/jpeg");
    expect(p.has("response-content-disposition")).toBe(false);
    expect([...p.keys()].filter((k) => /checksum/i.test(k))).toEqual([]);
    expect(link).not.toContain("secret-synthetic");
  });

  it("makes anything that is not an image a download", async () => {
    const link = await fileSigner(CONFIG, { requestHandler: refuse as never }).sign(
      KEY,
      "application/octet-stream",
    );
    expect(params(link).get("response-content-disposition")).toBe("attachment");
  });
});
