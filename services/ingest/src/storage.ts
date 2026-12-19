/**
 * ingest's object storage (F-12 §6): the S3 API only (CLAUDE.md §2 rule 10),
 * path-style, region us-east-1, TLS 1.3 minimum against the internal CA
 * (ADR-0030). Checksums are computed only where an operation requires one, so
 * no checksum trailer or query parameter reaches RustFS; ingest checks
 * integrity itself with SHA-256 and a full read-back.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Agent } from "node:https";
import type { Readable } from "node:stream";
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import type { StorageConfig } from "./config.js";

/** What ingest needs from object storage; tests use an in-memory twin. */
export interface Storage {
  put(key: string, body: Buffer, contentType?: string): Promise<void>;
  /** A streamed PUT of exactly `length` bytes; `signal` aborts it. */
  putStream(
    key: string,
    body: Readable,
    length: number,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** Reads an object whole and hashes it (the read-back). */
  hash(key: string): Promise<{ sha256: Buffer; size: number }>;
  deleteObject(key: string): Promise<void>;
  /** Deletes every object under a prefix; returns how many. */
  deletePrefix(prefix: string): Promise<number>;
  /**
   * The upload folders under `t/{tenant}/staging/`, each with its newest
   * object's time.
   */
  stagingFolders(tenantId: string): Promise<{ uploadId: string; newest: Date }[]>;
  ensureBucket(): Promise<void>;
}

const DELETE_CONCURRENCY = 8;

export class S3Storage implements Storage {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: StorageConfig, ca: Buffer = readFileSync(config.caFile)) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      requestHandler: {
        httpsAgent: new Agent({ ca, minVersion: "TLSv1.3", keepAlive: true, maxSockets: 32 }),
      },
    });
  }

  async put(key: string, body: Buffer, contentType = "application/octet-stream"): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentLength: body.length,
        ContentType: contentType,
      }),
    );
  }

  async putStream(
    key: string,
    body: Readable,
    length: number,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentLength: length,
        ContentType: contentType,
      }),
      signal ? { abortSignal: signal } : {},
    );
  }

  private async body(key: string): Promise<AsyncIterable<Uint8Array>> {
    const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!out.Body) throw new Error(`object ${key} has no body`);
    return out.Body as AsyncIterable<Uint8Array>;
  }

  async get(key: string): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of await this.body(key)) parts.push(Buffer.from(part));
    return Buffer.concat(parts);
  }

  async hash(key: string): Promise<{ sha256: Buffer; size: number }> {
    const h = createHash("sha256");
    let size = 0;
    for await (const part of await this.body(key)) {
      h.update(part);
      size += part.length;
    }
    return { sha256: h.digest(), size };
  }

  async deleteObject(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  private async *list(prefix: string): AsyncGenerator<{ key: string; modified: Date }> {
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ...(token ? { ContinuationToken: token } : {}),
        }),
      );
      for (const o of page.Contents ?? []) {
        if (o.Key) yield { key: o.Key, modified: o.LastModified ?? new Date(0) };
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  async deletePrefix(prefix: string): Promise<number> {
    // One DeleteObject per key: DeleteObjects needs a checksum header, and
    // this keeps to the calls every S3-compatible store implements alike.
    const keys: string[] = [];
    for await (const o of this.list(prefix)) keys.push(o.key);
    for (let i = 0; i < keys.length; i += DELETE_CONCURRENCY) {
      await Promise.all(keys.slice(i, i + DELETE_CONCURRENCY).map((k) => this.deleteObject(k)));
    }
    return keys.length;
  }

  async stagingFolders(tenantId: string): Promise<{ uploadId: string; newest: Date }[]> {
    const prefix = `t/${tenantId}/staging/`;
    const folders = new Map<string, Date>();
    for await (const o of this.list(prefix)) {
      const uploadId = o.key.slice(prefix.length).split("/")[0];
      if (!uploadId) continue;
      const seen = folders.get(uploadId);
      if (!seen || o.modified > seen) folders.set(uploadId, o.modified);
    }
    return [...folders].map(([uploadId, newest]) => ({ uploadId, newest }));
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (err) {
      const status = (err as S3ServiceException).$metadata?.httpStatusCode;
      if (status !== 404) throw err;
      try {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
      } catch (created) {
        // Another service created it first.
        const name = (created as { name?: string }).name;
        if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw created;
      }
    }
  }

  close(): void {
    this.client.destroy();
  }
}
