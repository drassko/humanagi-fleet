// S3Storage against a local HTTPS endpoint that records what it is sent
// (F-12 plan P4): path-style requests, no checksum headers or query
// parameters, ContentLength on PUTs, the staging listing, and a refusal of a
// TLS 1.2-only server. The development robot CA's server certificate (names
// localhost) stands in for the object store's; synthetic data only.
import { createServer, type Server } from "node:https";
import { Readable } from "node:stream";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CERTS_DIR } from "../test/setup/certs.js";
import { S3Storage } from "./storage.js";
import { readable } from "../test/fakes.js";

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

const tls = () => ({
  cert: readFileSync(join(CERTS_DIR, "servers", "robot-link", "cert.pem")),
  key: readFileSync(join(CERTS_DIR, "servers", "robot-link", "key.pem")),
});
const ca = () => readFileSync(join(CERTS_DIR, "root.pem"));
/** The request's path, without the SDK's `x-id` query parameter. */
const path = (url: string): string => url.split("?")[0] ?? url;

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

/** A fake S3 endpoint: records requests and answers from `reply`. */
async function fakeS3(
  reply: (s: Seen) => { status: number; body?: string; headers?: Record<string, string> },
  opts: { maxVersion?: "TLSv1.2" | "TLSv1.3" } = {},
): Promise<{ port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = createServer({ ...tls(), ...opts }, (req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const s = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(parts),
      };
      seen.push(s);
      const r = reply(s);
      res.writeHead(r.status, { "content-type": "application/xml", ...r.headers });
      res.end(r.body ?? "");
    });
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", () => r()));
  return { port: (server?.address() as AddressInfo).port, seen };
}

const storage = (port: number) =>
  new S3Storage(
    {
      endpoint: `https://localhost:${port}`,
      bucket: "humanagi",
      accessKey: "access",
      secretKey: "secret-synthetic",
      caFile: "",
    },
    ca(),
  );

describe("S3Storage", () => {
  it("puts path-style with ContentLength and no checksum headers or parameters", async () => {
    const s3 = await fakeS3(() => ({ status: 200 }));
    const s = storage(s3.port);
    await s.put("t/a/staging/u/0", Buffer.from("hello"));
    await s.putStream(
      "t/a/robots/r/runs/x/raw/c",
      readable(Buffer.from("whole file")),
      10,
      "image/jpeg",
    );
    s.close();
    expect(s3.seen.map((r) => [r.method, path(r.url)])).toEqual([
      ["PUT", "/humanagi/t/a/staging/u/0"],
      ["PUT", "/humanagi/t/a/robots/r/runs/x/raw/c"],
    ]);
    for (const r of s3.seen) {
      expect(Object.keys(r.headers).filter((h) => h.includes("checksum"))).toEqual([]);
      expect(r.url).not.toMatch(/checksum/i);
      expect(r.headers["x-amz-content-sha256"]).toBeDefined(); // SigV4 only
    }
    expect(s3.seen[1]?.headers["content-length"]).toBe("10");
    expect(s3.seen[1]?.headers["content-type"]).toBe("image/jpeg");
    expect(s3.seen[1]?.body.toString()).toBe("whole file");
  });

  it("an aborted streamed PUT rejects, with no unhandled error from its body", async () => {
    const s3 = await fakeS3(() => ({ status: 200 }));
    const s = storage(s3.port);
    const abort = new AbortController();
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("uncaughtException", onUnhandled);
    try {
      function* parts(): Generator<Buffer> {
        yield Buffer.alloc(1024, 1);
        abort.abort(); // as ingest does on a corrupt staging object
      }
      const body = Readable.from(parts());
      body.on("error", () => undefined);
      await expect(
        s.putStream("t/a/raw/x", body, 4096, "image/jpeg", abort.signal),
      ).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 200));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("uncaughtException", onUnhandled);
      s.close();
    }
  });

  it("reads back and hashes a whole object", async () => {
    const s3 = await fakeS3(() => ({
      status: 200,
      body: "abc",
      headers: { "content-type": "application/octet-stream" },
    }));
    const s = storage(s3.port);
    const h = await s.hash("t/a/k");
    s.close();
    expect(h.size).toBe(3);
    expect(h.sha256.toString("hex")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("lists staging folders with their newest object, and deletes a prefix key by key", async () => {
    const list = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult><Name>humanagi</Name><IsTruncated>false</IsTruncated>
<Contents><Key>t/a/staging/u1/0</Key><LastModified>2026-12-19T10:00:00.000Z</LastModified><Size>1</Size></Contents>
<Contents><Key>t/a/staging/u1/1</Key><LastModified>2026-12-19T11:00:00.000Z</LastModified><Size>1</Size></Contents>
<Contents><Key>t/a/staging/u2/0</Key><LastModified>2026-12-19T09:00:00.000Z</LastModified><Size>1</Size></Contents>
</ListBucketResult>`;
    const s3 = await fakeS3((r) =>
      r.method === "GET" ? { status: 200, body: list } : { status: 204 },
    );
    const s = storage(s3.port);
    const folders = await s.stagingFolders("a");
    expect(folders).toEqual([
      { uploadId: "u1", newest: new Date("2026-12-19T11:00:00.000Z") },
      { uploadId: "u2", newest: new Date("2026-12-19T09:00:00.000Z") },
    ]);
    expect(await s.deletePrefix("t/a/staging/")).toBe(3);
    s.close();
    expect(
      s3.seen
        .filter((r) => r.method === "DELETE")
        .map((r) => path(r.url))
        .sort(),
    ).toEqual([
      "/humanagi/t/a/staging/u1/0",
      "/humanagi/t/a/staging/u1/1",
      "/humanagi/t/a/staging/u2/0",
    ]);
  });

  it("creates the bucket when HEAD says it is missing", async () => {
    const s3 = await fakeS3((r) => (r.method === "HEAD" ? { status: 404 } : { status: 200 }));
    const s = storage(s3.port);
    await s.ensureBucket();
    s.close();
    expect(s3.seen.map((r) => [r.method, path(r.url)])).toEqual([
      ["HEAD", "/humanagi/"],
      ["PUT", "/humanagi/"],
    ]);
  });

  it("refuses a TLS 1.2-only server", async () => {
    const s3 = await fakeS3(() => ({ status: 200 }), { maxVersion: "TLSv1.2" });
    const s = storage(s3.port);
    await expect(s.ensureBucket()).rejects.toThrow();
    s.close();
    expect(s3.seen).toEqual([]);
  });
});
