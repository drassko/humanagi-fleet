/**
 * Ingest.Fetch (F-18a design §2): a robot pulls a file it was offered, by the
 * delivery ID and the file's SHA-256, in chunks of up to 1 MiB, each with its
 * SHA-256, from `from_index`. Served only while the calling robot (its client
 * certificate) has an open delivery naming that hash. Refusals are plain gRPC
 * status codes with the reason as the message (the Python 3.8 shim has no
 * grpcio-status): NOT_FOUND "not_offered", FAILED_PRECONDITION
 * "delivery_closed", OUT_OF_RANGE "bad_index".
 */
import { createHash } from "node:crypto";
import { status } from "@grpc/grpc-js";
import type { FetchChunk, FetchRequest } from "@humanagi/proto";
import type { Scope } from "@humanagi/db";
import type { Logger } from "@humanagi/shared";
import type { IngestDb } from "./upload.js";
import type { Stats } from "./stats.js";

export const FETCH_CHUNK_BYTES = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FetchIo {
  write(chunk: FetchChunk): void;
  end(): void;
  fail(code: status, details: string): void;
  isOpen(): boolean;
}

export interface FetchDeps {
  db: Pick<IngestDb, "deliveryFileOpen">;
  stats: Stats;
  log: Logger;
}

/** Serves one Fetch call. Never throws: every outcome ends the call. */
export async function serveFetch(
  deps: FetchDeps,
  s: Scope,
  req: FetchRequest,
  io: FetchIo,
): Promise<void> {
  const log = deps.log.child({ delivery_id: req.deliveryId });
  const refuse = (code: status, reason: string): void => {
    deps.stats.inc(`fetch.refused.${reason}`);
    log.info({ event: "ingest.fetch.refused", reason }, "fetch refused");
    io.fail(code, reason);
  };
  if (!UUID.test(req.deliveryId) || req.sha256.length !== 32) {
    refuse(status.NOT_FOUND, "not_offered");
    return;
  }
  let found;
  try {
    found = await deps.db.deliveryFileOpen(s, {
      deliveryId: req.deliveryId,
      sha256: Buffer.from(req.sha256),
    });
  } catch (err) {
    deps.stats.inc("fetch.failed");
    log.warn({ event: "ingest.fetch.failed", err }, "fetch not served");
    io.fail(status.UNAVAILABLE, "ingest unavailable");
    return;
  }
  if (found.status === "not_offered") {
    refuse(status.NOT_FOUND, "not_offered");
    return;
  }
  if (found.status === "closed") {
    refuse(status.FAILED_PRECONDITION, "delivery_closed");
    return;
  }
  const bytes = found.bytes;
  const count = Math.max(1, Math.ceil(bytes.length / FETCH_CHUNK_BYTES));
  if (req.fromIndex >= count) {
    refuse(status.OUT_OF_RANGE, "bad_index");
    return;
  }
  for (let index = req.fromIndex; index < count; index += 1) {
    if (!io.isOpen()) return;
    const data = bytes.subarray(index * FETCH_CHUNK_BYTES, (index + 1) * FETCH_CHUNK_BYTES);
    io.write({
      index,
      data,
      sha256: createHash("sha256").update(data).digest(),
      last: index === count - 1,
    });
  }
  deps.stats.inc("fetch.served");
  log.info(
    {
      event: "ingest.fetch.served",
      size: bytes.length,
      from_index: req.fromIndex,
      chunks: count - req.fromIndex,
    },
    "file served",
  );
  io.end();
}
