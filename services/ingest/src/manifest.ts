/**
 * A manifest's last chunk (F-12 §2, §4.5): its staging objects are read into
 * memory (at most 4 MiB) and checked, the JSON is validated, and the manifest
 * is accepted or refused whole in one transaction holding the run lock
 * (`acceptManifest`). An accepted manifest that adds entries is written to
 * `manifests/{seq}.json` and read back inside that transaction.
 */
import { createHash } from "node:crypto";
import { ChunkRejectReason, type Chunk } from "@humanagi/proto";
import { stagingPrefix, type Scope } from "@humanagi/db";
import type { Logger } from "@humanagi/shared";
import { MAX_MANIFEST_BYTES, validateManifest } from "@humanagi/shared/manifest";
import type { Stats } from "./stats.js";
import type { Storage } from "./storage.js";
import type { IngestDb } from "./upload.js";

const R = ChunkRejectReason;
const sha = (data: Uint8Array): Buffer => createHash("sha256").update(data).digest();

/** What the stream gives the manifest step: its database, storage and answers. */
export interface ManifestContext {
  db: IngestDb;
  storage: Storage;
  stats: Stats;
  log: Logger;
  scope: Scope;
  streamId: string;
  /** Throws when the stream is closed. */
  check(): void;
  /** Closes the stream as superseded; never returns. */
  superseded(): never;
  refuse(reason: ChunkRejectReason): Promise<void>;
  verified(): void;
  /** Resets the upload (guarded) and deletes its staging objects. */
  reset(): Promise<void>;
}

export async function finishManifest(
  m: ManifestContext,
  chunk: Chunk,
  uploadId: string,
): Promise<void> {
  const prefix = stagingPrefix(m.scope.tenantId, uploadId);
  const rows = await m.db.storedChunks(m.scope, uploadId);
  const total = rows.reduce((s, r) => s + r.size, 0);
  const claimedSha = Buffer.from(chunk.fileSha256);
  if (claimedSha.length !== 32 || Number(chunk.fileSize) !== total || total > MAX_MANIFEST_BYTES) {
    await m.reset();
    return m.refuse(R.CHUNK_REJECT_REASON_FILE_SHA256_MISMATCH);
  }
  const parts: Buffer[] = [];
  for (const r of rows) {
    m.check();
    const part = await m.storage.get(`${prefix}${r.index}`);
    if (part.length !== r.size || !sha(part).equals(r.sha256)) {
      m.log.warn({ event: "ingest.assembly_failed" }, "a staged manifest chunk is corrupt; reset");
      await m.reset();
      return m.refuse(R.CHUNK_REJECT_REASON_STORAGE_ERROR);
    }
    parts.push(part);
  }
  const bytes = Buffer.concat(parts);
  const digest = sha(bytes);
  if (!digest.equals(claimedSha)) {
    await m.reset();
    return m.refuse(R.CHUNK_REJECT_REASON_FILE_SHA256_MISMATCH);
  }

  // Validation (§2): JSON, the schema and its code checks, and the run.
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString("utf8"));
  } catch {
    json = undefined;
  }
  const checked = json === undefined ? undefined : validateManifest(json);
  if (!checked?.ok || checked.manifest.run_id !== chunk.runId) {
    m.log.warn(
      {
        event: "ingest.manifest.invalid",
        pointer: checked && !checked.ok ? checked.pointer : undefined,
        detail: checked && !checked.ok ? checked.message : "not JSON, or another run",
      },
      "manifest refused",
    );
    await m.reset();
    return m.refuse(R.CHUNK_REJECT_REASON_MANIFEST_INVALID);
  }

  m.check();
  const result = await m.db.acceptManifest(m.scope, {
    uploadId,
    streamId: m.streamId,
    siteId: m.scope.siteId,
    manifest: checked.manifest,
    sha256: digest,
    size: bytes.length,
    fileId: chunk.fileId,
    writeObject: async (key) => {
      await m.storage.put(key, bytes, "application/json");
      const back = await m.storage.hash(key);
      if (!back.sha256.equals(digest) || back.size !== bytes.length) {
        m.stats.inc("readback_mismatches");
        m.log.error({ event: "ingest.readback.mismatch", key }, "the stored manifest differs");
        throw new Error("manifest read-back mismatch");
      }
    },
  });
  if (result === "superseded") m.superseded();
  if ("refused" in result) {
    // acceptManifest has reset the upload; its staging objects go now.
    await deleteQuietly(m, () => m.storage.deletePrefix(prefix));
    return m.refuse(R[`CHUNK_REJECT_REASON_${result.refused}`]);
  }
  for (const key of result.lostObjectKeys) {
    await deleteQuietly(m, () => m.storage.deleteObject(key));
  }
  await deleteQuietly(m, () => m.storage.deletePrefix(prefix));
  m.stats.inc("manifests_accepted");
  m.log.info(
    {
      event: "ingest.manifest.accepted",
      outcome: result.outcome,
      mission_run_id: result.runId,
      entries: checked.manifest.entries.length,
      final: checked.manifest.final,
    },
    "manifest accepted",
  );
  m.verified();
}

async function deleteQuietly(m: ManifestContext, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    m.log.warn({ event: "ingest.cleanup_failed", err }, "objects left for the sweeper");
  }
}
