/**
 * ingest's database access (F-12, design docs/designs/F-12-upload-integrity.md
 * §2–§8 and the plan's Contracts; ADR-0044 note). Every entry point is one
 * transaction under ingest's tenant role and a named exempt write: uploads are
 * robot data, not changes people or integrations make (brainstorm Q6). The
 * definer functions of the sweeper run on a dedicated connection.
 *
 * Writes that belong to one stream are guarded by the file's stream token
 * (`upload_files.stream_id`): a stream that lost it changes nothing and gets
 * "superseded".
 */
import { randomUUID } from "node:crypto";
import {
  compareManifest,
  type Entry,
  type FileEntry,
  type LostEntry,
  type RunManifest,
  type SkippedEntry,
  type StoredEntries,
} from "@humanagi/shared/manifest";
import type { LiveBus } from "@humanagi/shared/live";
import type { Query } from "./audited-tx.js";
import type { CoreDb } from "./core.js";
import { DbError, type DedicatedClient } from "./robot-link.js";

/** The one reason uploads carry no audit row (ADR-0044 note from F-12). */
const UNAUDITED = "robot uploads (F-12)";

/** Who is uploading: from the certificate and the stream. */
export interface Scope {
  tenantId: string;
  robotId: string;
  /** The robot's current site, from the certificate cache; run events name the run's own site. */
  siteId: string;
  correlationId: string;
}

/** The refusals ingest records for the robot page (§4.6: reasons 2, 3, 5, 6, 8–11). */
export type RecordedReason =
  | "FILE_SHA256_MISMATCH"
  | "FILE_SHA256_CONFLICT"
  | "TOO_LARGE"
  | "UNKNOWN_RUN"
  | "MANIFEST_INVALID"
  | "MANIFEST_CONFLICT"
  | "NOT_LISTED"
  | "SENSOR_NOT_ATTACHED";

export interface UploadCapture {
  id: string;
  objectKey: string;
  size: number;
  sha256: Buffer;
  contentType: string;
}

export type OpenedUpload =
  | {
      uploadId: string;
      nextIndex: number;
      bytesReceived: number;
      state: "receiving" | "verified";
      capture?: UploadCapture;
    }
  | { refused: "UNKNOWN_RUN" | "NOT_LISTED" };

export type ManifestResult =
  | { outcome: "duplicate" | "appended"; runId: string; lostObjectKeys: string[] }
  | { refused: "MANIFEST_CONFLICT" | "SENSOR_NOT_ATTACHED" | "TOO_LARGE" }
  | "superseded";

function ctx(s: Scope) {
  return {
    tenantId: s.tenantId,
    requestId: s.correlationId,
    actor: { kind: "robot" as const, robotId: s.robotId },
  };
}

function wrap(err: unknown): DbError {
  return err instanceof DbError
    ? err
    : new DbError(err instanceof Error ? err.message : String(err), { cause: err });
}

async function inTx<T>(core: CoreDb, s: Scope, fn: (q: Query) => Promise<T>): Promise<T> {
  try {
    return await core.tx(ctx(s), fn, { auditExempt: UNAUDITED });
  } catch (err) {
    if (err instanceof Refusal || err instanceof Superseded) throw err;
    throw wrap(err);
  }
}

/** Rolls an acceptManifest transaction back with a refusal. */
class Refusal extends Error {
  constructor(readonly reason: "MANIFEST_CONFLICT" | "SENSOR_NOT_ATTACHED" | "TOO_LARGE") {
    super(reason);
  }
}

/** Rolls a transaction back because the stream lost its token. */
class Superseded extends Error {}

/** The object key of a capture file (design "Departures from the architecture"). */
export function captureObjectKey(
  tenantId: string,
  robotId: string,
  runId: string,
  captureId: string,
): string {
  return `t/${tenantId}/robots/${robotId}/runs/${runId}/raw/${captureId}`;
}

export function manifestObjectKey(
  tenantId: string,
  robotId: string,
  runId: string,
  seq: number,
): string {
  return `t/${tenantId}/robots/${robotId}/runs/${runId}/manifests/${seq}.json`;
}

/** The staging prefix of an upload; chunk `i` is `${prefix}${i}`. */
export function stagingPrefix(tenantId: string, uploadId: string): string {
  return `t/${tenantId}/staging/${uploadId}/`;
}

/**
 * Takes the file's stream token and returns where the upload stands (§4.1).
 * A data file needs a run for this robot (`UNKNOWN_RUN`) and a listed or
 * verified capture (`NOT_LISTED`).
 */
export async function openUpload(
  core: CoreDb,
  s: Scope,
  a: { robotRunId: string; fileId: string; kind: "manifest" | "capture"; streamId: string },
): Promise<OpenedUpload> {
  return inTx(core, s, async (q) => {
    let runId: string | null = null;
    let capture: (UploadCapture & { state: string }) | undefined;
    if (a.kind === "capture") {
      const runs = await q.query<{ id: string }>(
        "SELECT id FROM app.mission_runs WHERE tenant_id = $1 AND robot_id = $2 AND robot_run_id = $3",
        [s.tenantId, s.robotId, a.robotRunId],
      );
      runId = runs[0]?.id ?? null;
      if (runId === null) return { refused: "UNKNOWN_RUN" };
      const caps = await q.query<{
        id: string;
        object_key: string;
        size: string;
        sha256: Buffer;
        content_type: string;
        state: string;
      }>(
        `SELECT id, object_key, size, sha256, content_type, state FROM app.captures
         WHERE tenant_id = $1 AND run_id = $2 AND file_id = $3`,
        [s.tenantId, runId, a.fileId],
      );
      const c = caps[0];
      if (c === undefined || c.state === "lost") return { refused: "NOT_LISTED" };
      capture = {
        id: c.id,
        objectKey: c.object_key,
        size: Number(c.size),
        sha256: c.sha256,
        contentType: c.content_type,
        state: c.state,
      };
    }
    const rows = await q.query<{
      id: string;
      next_index: number;
      bytes_received: string;
      state: "receiving" | "verified";
    }>(
      `INSERT INTO app.upload_files
         (tenant_id, robot_id, robot_run_id, file_id, kind, run_id, stream_id, correlation_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (tenant_id, robot_id, robot_run_id, file_id) DO UPDATE
         SET stream_id = EXCLUDED.stream_id, correlation_id = EXCLUDED.correlation_id,
             last_chunk_at = now(),
             run_id = coalesce(app.upload_files.run_id, EXCLUDED.run_id)
       RETURNING id, next_index, bytes_received, state`,
      [s.tenantId, s.robotId, a.robotRunId, a.fileId, a.kind, runId, a.streamId, s.correlationId],
    );
    const row = rows[0];
    if (row === undefined)
      throw new DbError("upload_files upsert returned no row", { cause: undefined });
    const opened: OpenedUpload = {
      uploadId: row.id,
      nextIndex: row.next_index,
      bytesReceived: Number(row.bytes_received),
      state: row.state,
    };
    if (capture !== undefined) {
      opened.capture = {
        id: capture.id,
        objectKey: capture.objectKey,
        size: capture.size,
        sha256: capture.sha256,
        contentType: capture.contentType,
      };
    }
    return opened;
  });
}

/** Records chunk `index` as durably staged (§4.2); RECEIVED may be sent once this returns "recorded". */
export async function recordChunk(
  core: CoreDb,
  s: Scope,
  a: { uploadId: string; streamId: string; index: number; sha256: Buffer; size: number },
): Promise<"recorded" | "superseded"> {
  return inTx(core, s, async (q) => {
    const moved = await q.query(
      `UPDATE app.upload_files
       SET next_index = next_index + 1, bytes_received = bytes_received + $5, last_chunk_at = now()
       WHERE tenant_id = $1 AND id = $2 AND stream_id = $3 AND next_index = $4 AND state = 'receiving'
       RETURNING id`,
      [s.tenantId, a.uploadId, a.streamId, a.index, a.size],
    );
    if (moved.length === 0) return "superseded";
    await q.query(
      `INSERT INTO app.upload_chunks (tenant_id, upload_file_id, index, sha256, size)
       VALUES ($1, $2, $3, $4, $5)`,
      [s.tenantId, a.uploadId, a.index, a.sha256, a.size],
    );
    return "recorded";
  });
}

/** The chunks stored for an upload, in order. */
export async function storedChunks(
  core: CoreDb,
  s: Scope,
  uploadId: string,
): Promise<{ index: number; sha256: Buffer; size: number }[]> {
  return inTx(core, s, (q) =>
    q.query<{ index: number; sha256: Buffer; size: number }>(
      `SELECT index, sha256, size FROM app.upload_chunks
       WHERE tenant_id = $1 AND upload_file_id = $2 ORDER BY index`,
      [s.tenantId, uploadId],
    ),
  );
}

/** Discards an upload's chunks so it starts again from chunk 0 (§4.3). */
export async function resetUpload(
  core: CoreDb,
  s: Scope,
  a: { uploadId: string; streamId: string },
): Promise<"reset" | "superseded"> {
  return inTx(core, s, async (q) => {
    const reset = await q.query(
      `UPDATE app.upload_files SET next_index = 0, bytes_received = 0
       WHERE tenant_id = $1 AND id = $2 AND stream_id = $3 AND state = 'receiving'
       RETURNING id`,
      [s.tenantId, a.uploadId, a.streamId],
    );
    if (reset.length === 0) return "superseded";
    await q.query("DELETE FROM app.upload_chunks WHERE tenant_id = $1 AND upload_file_id = $2", [
      s.tenantId,
      a.uploadId,
    ]);
    return "reset";
  });
}

/** Sets a run to all_accounted_for when it is final and nothing is left listed; clears its refusals. */
async function recomputeStatus(q: Query, tenantId: string, runId: string): Promise<void> {
  const ended = await q.query(
    `UPDATE app.mission_runs m SET data_status = 'all_accounted_for', ended_at = now()
     WHERE m.tenant_id = $1 AND m.id = $2 AND m.data_status = 'awaiting_files'
       AND m.final_manifest_sha256 IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app.captures c
                       WHERE c.tenant_id = m.tenant_id AND c.run_id = m.id AND c.state = 'listed')
     RETURNING id`,
    [tenantId, runId],
  );
  if (ended.length > 0) {
    await q.query("DELETE FROM app.upload_refusals WHERE tenant_id = $1 AND run_id = $2", [
      tenantId,
      runId,
    ]);
  }
}

async function publish(live: LiveBus, q: Query, s: Scope, siteId: string): Promise<void> {
  await live.publish(
    {
      v: 1,
      type: "robot.captures.changed",
      tenantId: s.tenantId,
      siteId,
      robotId: s.robotId,
      at: new Date().toISOString(),
    },
    q,
  );
}

/**
 * Commits a verified data file (§4.3 step 3): locks the run, marks the upload
 * and the capture verified, writes the ready-for-analysis row (ADR-0046),
 * recomputes the run's data status, clears the file's refusals and publishes.
 * "lost" means the capture was declared lost while the file uploaded.
 */
export async function commitCaptureFile(
  core: CoreDb,
  live: LiveBus,
  s: Scope,
  a: { uploadId: string; streamId: string; captureId: string },
): Promise<"verified" | "superseded" | "lost"> {
  try {
    return await inTx(core, s, async (q) => {
      const runs = await q.query<{ id: string; site_id: string; robot_run_id: string }>(
        `SELECT m.id, m.site_id, m.robot_run_id FROM app.mission_runs m
         JOIN app.captures c ON c.tenant_id = m.tenant_id AND c.run_id = m.id
         WHERE c.tenant_id = $1 AND c.id = $2
         FOR UPDATE OF m`,
        [s.tenantId, a.captureId],
      );
      const run = runs[0];
      if (run === undefined) throw new DbError("capture without a run", { cause: undefined });
      const caps = await q.query<{ state: string; file_id: string }>(
        "SELECT state, file_id FROM app.captures WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
        [s.tenantId, a.captureId],
      );
      const cap = caps[0];
      if (cap === undefined || cap.state === "lost") return "lost";
      const done = await q.query(
        `UPDATE app.upload_files SET state = 'verified', verified_at = now()
         WHERE tenant_id = $1 AND id = $2 AND stream_id = $3 AND state = 'receiving'
         RETURNING id`,
        [s.tenantId, a.uploadId, a.streamId],
      );
      if (done.length === 0) throw new Superseded();
      await q.query("DELETE FROM app.upload_chunks WHERE tenant_id = $1 AND upload_file_id = $2", [
        s.tenantId,
        a.uploadId,
      ]);
      await q.query(
        `UPDATE app.captures SET state = 'verified', verified_at = now()
         WHERE tenant_id = $1 AND id = $2 AND state = 'listed'`,
        [s.tenantId, a.captureId],
      );
      await q.query(
        `INSERT INTO app.analysis_ready (tenant_id, capture_id, run_id, correlation_id)
         VALUES ($1, $2, $3, $4)`,
        [s.tenantId, a.captureId, run.id, s.correlationId],
      );
      await q.query(
        `DELETE FROM app.upload_refusals
         WHERE tenant_id = $1 AND robot_id = $2 AND robot_run_id = $3 AND file_id = $4`,
        [s.tenantId, s.robotId, run.robot_run_id, cap.file_id],
      );
      await recomputeStatus(q, s.tenantId, run.id);
      await publish(live, q, s, run.site_id);
      return "verified";
    });
  } catch (err) {
    if (err instanceof Superseded) return "superseded";
    throw err;
  }
}

/**
 * Upserts a refusal row for the robot page (§4.6) and publishes. With no
 * `runId`, the run is found by the robot's own run ID when it exists, so the
 * row clears when the run ends (§4.6's clearing rule).
 */
export async function recordRefusal(
  core: CoreDb,
  live: LiveBus,
  s: Scope,
  a: { robotRunId: string; fileId: string; reason: RecordedReason; runId: string | null },
): Promise<void> {
  await inTx(core, s, async (q) => {
    await q.query(
      `INSERT INTO app.upload_refusals (tenant_id, robot_id, robot_run_id, file_id, reason, run_id)
       VALUES ($1, $2, $3, $4, $5, coalesce($6::uuid,
         (SELECT m.id FROM app.mission_runs m
          WHERE m.tenant_id = $1 AND m.robot_id = $2 AND m.robot_run_id::text = $3)))
       ON CONFLICT (tenant_id, robot_id, robot_run_id, file_id, reason) DO UPDATE
         SET count = app.upload_refusals.count + 1, last_at = now(),
             run_id = coalesce(app.upload_refusals.run_id, EXCLUDED.run_id)`,
      [s.tenantId, s.robotId, a.robotRunId, a.fileId, a.reason, a.runId],
    );
    await publish(live, q, s, s.siteId);
  });
}

// --- Manifests (§2, §3, §4.5) -----------------------------------------------------

interface RunRow {
  id: string;
  site_id: string;
  assignment_id: string;
  final_manifest_sha256: Buffer | null;
  next_seq: number;
  kit_changed: boolean;
}

/** UTC milliseconds, so a robot's +02:00 timestamp equals its stored instant. */
function instant(text: string): string {
  return new Date(text).toISOString();
}

/** The entry as compared: timestamps normalised. Stored entries are rebuilt the same way. */
function normalised(entry: Entry): Entry {
  return entry.kind === "file" ? { ...entry, captured_at: instant(entry.captured_at) } : entry;
}

async function storedEntries(q: Query, tenantId: string, run: RunRow): Promise<StoredEntries> {
  const caps = await q.query<{
    file_id: string;
    slot: string;
    output: string;
    poi_ref: string | null;
    task_ref: string | null;
    captured_at: Date;
    pose: FileEntry["pose"];
    metadata: Record<string, unknown>;
    size: string;
    sha256: Buffer;
    state: "listed" | "verified" | "lost";
    lost_reason: string | null;
  }>(
    `SELECT file_id, slot, output, poi_ref, task_ref, captured_at, pose, metadata, size, sha256,
            state, lost_reason
     FROM app.captures WHERE tenant_id = $1 AND run_id = $2`,
    [tenantId, run.id],
  );
  const files = new Map<string, { entry: FileEntry; state: "listed" | "verified" | "lost" }>();
  const lost = new Map<string, LostEntry>();
  for (const c of caps) {
    files.set(c.file_id, {
      entry: {
        kind: "file",
        file_id: c.file_id,
        slot: c.slot,
        output: c.output,
        poi: c.poi_ref,
        task: c.task_ref,
        captured_at: c.captured_at.toISOString(),
        pose: c.pose,
        size: Number(c.size),
        sha256: c.sha256.toString("hex"),
        metadata: c.metadata,
      },
      state: c.state,
    });
    if (c.state === "lost") {
      lost.set(c.file_id, { kind: "lost", file_id: c.file_id, reason: c.lost_reason ?? "" });
    }
  }
  const skipRows = await q.query<{
    skip_id: string;
    poi_ref: string | null;
    task_ref: string | null;
    slot: string | null;
    reason: string;
  }>(
    "SELECT skip_id, poi_ref, task_ref, slot, reason FROM app.run_skips WHERE tenant_id = $1 AND run_id = $2",
    [tenantId, run.id],
  );
  const skips = new Map<string, SkippedEntry>(
    skipRows.map((r) => [
      r.skip_id,
      {
        kind: "skipped",
        skip_id: r.skip_id,
        poi: r.poi_ref,
        task: r.task_ref,
        slot: r.slot,
        reason: r.reason,
      },
    ]),
  );
  return { final: run.final_manifest_sha256 !== null, files, lost, skips };
}

interface Resolved {
  descriptorId: string;
  descriptorVersion: string;
  dataKind: string;
  contentType: string;
}

/** §3: the slot on the run's kit, its sensor type, the highest stored minor, the output. */
async function resolver(
  q: Query,
  tenantId: string,
  assignmentId: string,
): Promise<(slot: string, output: string) => Promise<Resolved | undefined>> {
  const rows = await q.query<{
    snapshot: { slots?: { slot: string; sensorType: { id: string; major: number } }[] };
  }>("SELECT snapshot FROM app.sensor_platform_assignments WHERE tenant_id = $1 AND id = $2", [
    tenantId,
    assignmentId,
  ]);
  const slots = rows[0]?.snapshot.slots ?? [];
  const cache = new Map<
    string,
    {
      version: string;
      body: { outputs?: { id: string; dataKind: string; format?: string }[] };
    } | null
  >();
  return async (slot, output) => {
    const s = slots.find((x) => x.slot === slot);
    if (s === undefined) return undefined;
    const key = `${s.sensorType.id}@${s.sensorType.major}`;
    if (!cache.has(key)) {
      const d = await q.query<{
        version: string;
        body: { outputs?: { id: string; dataKind: string; format?: string }[] };
      }>(
        `SELECT version, body FROM app.sensor_descriptors
         WHERE id = $1 AND major = $2 ORDER BY minor DESC LIMIT 1`,
        [s.sensorType.id, s.sensorType.major],
      );
      cache.set(key, d[0] ?? null);
    }
    const d = cache.get(key);
    const out = d?.body.outputs?.find((o) => o.id === output);
    if (d == null || out === undefined) return undefined;
    const contentType =
      out.dataKind === "image" && out.format === "jpeg"
        ? "image/jpeg"
        : out.dataKind === "image" && out.format === "png"
          ? "image/png"
          : "application/octet-stream";
    return {
      descriptorId: s.sensorType.id,
      descriptorVersion: d.version,
      dataKind: out.dataKind,
      contentType,
    };
  };
}

async function currentAttachment(q: Query, s: Scope): Promise<string | undefined> {
  const rows = await q.query<{ assignment_id: string }>(
    `SELECT assignment_id FROM app.sensor_attachments
     WHERE tenant_id = $1 AND robot_id = $2 AND detached_at IS NULL`,
    [s.tenantId, s.robotId],
  );
  return rows[0]?.assignment_id;
}

/**
 * Accepts a validated manifest (§2, §4.5), in this order: for a new run, resolve
 * the robot's kit (none refuses with nothing written); create or lock the run;
 * compare; resolve new entries' slots; on a refusal roll everything back and
 * reset the manifest's upload; on append allocate `seq`, insert, call
 * `writeObject` (PUT and read-back) and commit. A duplicate still records a
 * kit change. `lostObjectKeys` are files that will never be verified.
 */
export async function acceptManifest(
  core: CoreDb,
  live: LiveBus,
  s: Scope,
  a: {
    uploadId: string;
    streamId: string;
    siteId: string;
    manifest: RunManifest;
    sha256: Buffer;
    size: number;
    fileId: string;
    writeObject: (key: string) => Promise<void>;
  },
): Promise<ManifestResult> {
  try {
    return await inTx(core, s, async (q) => {
      let run = await lockRun(q, s, a.manifest.run_id);
      const attached = await currentAttachment(q, s);
      if (run === undefined) {
        if (attached === undefined) throw new Refusal("SENSOR_NOT_ATTACHED");
        await q.query(
          `INSERT INTO app.mission_runs (tenant_id, site_id, robot_id, robot_run_id, assignment_id)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (tenant_id, robot_id, robot_run_id) DO NOTHING`,
          [s.tenantId, a.siteId, s.robotId, a.manifest.run_id, attached],
        );
        run = await lockRun(q, s, a.manifest.run_id);
        if (run === undefined)
          throw new DbError("run insert returned no row", { cause: undefined });
      }
      if (attached !== run.assignment_id && !run.kit_changed) {
        await q.query(
          "UPDATE app.mission_runs SET kit_changed = true WHERE tenant_id = $1 AND id = $2",
          [s.tenantId, run.id],
        );
      }

      const incoming: RunManifest = { ...a.manifest, entries: a.manifest.entries.map(normalised) };
      const outcome = compareManifest(await storedEntries(q, s.tenantId, run), incoming);
      if (outcome.kind === "conflict") throw new Refusal("MANIFEST_CONFLICT");
      if (outcome.kind === "too_large") throw new Refusal("TOO_LARGE");

      const done = await q.query(
        `UPDATE app.upload_files SET state = 'verified', verified_at = now(), run_id = $4
         WHERE tenant_id = $1 AND id = $2 AND stream_id = $3 AND state = 'receiving'
         RETURNING id`,
        [s.tenantId, a.uploadId, a.streamId, run.id],
      );
      if (done.length === 0) throw new Superseded();
      await q.query("DELETE FROM app.upload_chunks WHERE tenant_id = $1 AND upload_file_id = $2", [
        s.tenantId,
        a.uploadId,
      ]);
      // Any accepted manifest of the run, a duplicate too, clears the
      // robot's refusals of the run's manifests (§4.6).
      const cleared = await q.query(
        `DELETE FROM app.upload_refusals
         WHERE tenant_id = $1 AND robot_id = $2 AND robot_run_id = $3 AND file_id LIKE 'manifest.%'
         RETURNING file_id`,
        [s.tenantId, s.robotId, a.manifest.run_id],
      );
      if (outcome.kind === "duplicate") {
        if (cleared.length > 0) await publish(live, q, s, run.site_id);
        return { outcome: "duplicate" as const, runId: run.id, lostObjectKeys: [] };
      }

      const resolve = await resolver(q, s.tenantId, run.assignment_id);
      const resolved: Resolved[] = [];
      for (const f of outcome.files) {
        const r = await resolve(f.slot, f.output);
        if (r === undefined) throw new Refusal("SENSOR_NOT_ATTACHED");
        resolved.push(r);
      }

      const seq = run.next_seq;
      const manifestKey = manifestObjectKey(s.tenantId, s.robotId, run.id, seq);
      const inserted = await q.query<{ id: string }>(
        `INSERT INTO app.run_manifests
           (tenant_id, run_id, seq, file_id, sha256, size, object_key, entry_count, final, correlation_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [
          s.tenantId,
          run.id,
          seq,
          a.fileId,
          a.sha256,
          a.size,
          manifestKey,
          a.manifest.entries.length,
          a.manifest.final,
          s.correlationId,
        ],
      );
      const manifestId = inserted[0]?.id;
      for (const [i, f] of outcome.files.entries()) {
        const r = resolved[i] as Resolved;
        const captureId = randomUUID();
        await q.query(
          `INSERT INTO app.captures
             (id, tenant_id, run_id, robot_id, file_id, poi_ref, task_ref, slot, output, assignment_id,
              descriptor_id, descriptor_version, data_kind, content_type, captured_at, pose, metadata,
              size, sha256, object_key, manifest_id, correlation_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb,
                   $17::jsonb, $18, $19, $20, $21, $22)`,
          [
            captureId,
            s.tenantId,
            run.id,
            s.robotId,
            f.file_id,
            f.poi,
            f.task,
            f.slot,
            f.output,
            run.assignment_id,
            r.descriptorId,
            r.descriptorVersion,
            r.dataKind,
            r.contentType,
            f.captured_at,
            f.pose === null ? null : JSON.stringify(f.pose),
            JSON.stringify(f.metadata),
            f.size,
            Buffer.from(f.sha256, "hex"),
            captureObjectKey(s.tenantId, s.robotId, run.id, captureId),
            manifestId,
            s.correlationId,
          ],
        );
      }
      const lostObjectKeys: string[] = [];
      for (const l of outcome.lost) {
        const rows = await q.query<{ object_key: string }>(
          `UPDATE app.captures SET state = 'lost', lost_reason = $4
           WHERE tenant_id = $1 AND run_id = $2 AND file_id = $3 AND state = 'listed'
           RETURNING object_key`,
          [s.tenantId, run.id, l.file_id, l.reason],
        );
        for (const r of rows) lostObjectKeys.push(r.object_key);
      }
      for (const k of outcome.skips) {
        await q.query(
          `INSERT INTO app.run_skips (tenant_id, run_id, skip_id, poi_ref, task_ref, slot, reason, manifest_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [s.tenantId, run.id, k.skip_id, k.poi, k.task, k.slot, k.reason, manifestId],
        );
      }
      await q.query(
        `UPDATE app.mission_runs
         SET next_seq = next_seq + 1,
             final_manifest_sha256 = CASE WHEN $3 THEN $4::bytea ELSE final_manifest_sha256 END
         WHERE tenant_id = $1 AND id = $2`,
        [s.tenantId, run.id, outcome.final, a.sha256],
      );
      await recomputeStatus(q, s.tenantId, run.id);
      await a.writeObject(manifestKey);
      await publish(live, q, s, run.site_id);
      return { outcome: "appended" as const, runId: run.id, lostObjectKeys };
    });
  } catch (err) {
    if (err instanceof Superseded) return "superseded";
    if (err instanceof Refusal) {
      const reset = await resetUpload(core, s, { uploadId: a.uploadId, streamId: a.streamId });
      return reset === "superseded" ? "superseded" : { refused: err.reason };
    }
    throw err;
  }
}

async function lockRun(q: Query, s: Scope, robotRunId: string): Promise<RunRow | undefined> {
  const rows = await q.query<RunRow>(
    `SELECT id, site_id, assignment_id, final_manifest_sha256, next_seq, kit_changed
     FROM app.mission_runs WHERE tenant_id = $1 AND robot_id = $2 AND robot_run_id = $3
     FOR UPDATE`,
    [s.tenantId, s.robotId, robotRunId],
  );
  return rows[0];
}

// --- The sweeper's definer functions (§6), on a dedicated connection ----------------

/** Resets uploads idle for `idleSeconds` and expires old refusals; returns the reset uploads. */
export async function sweepStale(
  client: DedicatedClient,
  idleSeconds: number,
): Promise<{ tenantId: string; uploadId: string }[]> {
  const rows = await client.query<{ out_tenant_id: string; out_upload_id: string }>(
    "SELECT * FROM app.ingest_sweep_stale(make_interval(secs => $1))",
    [idleSeconds],
  );
  return rows.map((r) => ({ tenantId: r.out_tenant_id, uploadId: r.out_upload_id }));
}

/** Every tenant with its uploads in progress (`uploadId` null for a tenant with none). */
export async function receivingUploads(
  client: DedicatedClient,
): Promise<{ tenantId: string; uploadId: string | null }[]> {
  const rows = await client.query<{ out_tenant_id: string; out_upload_id: string | null }>(
    "SELECT * FROM app.ingest_receiving_uploads()",
  );
  return rows.map((r) => ({ tenantId: r.out_tenant_id, uploadId: r.out_upload_id }));
}

/** Object keys of captures still listed in runs abandoned since `since`. */
export async function abandonedCaptures(
  client: DedicatedClient,
  since: Date,
): Promise<{ tenantId: string; objectKey: string }[]> {
  const rows = await client.query<{ out_tenant_id: string; out_object_key: string }>(
    "SELECT * FROM app.ingest_abandoned_captures($1)",
    [since],
  );
  return rows.map((r) => ({ tenantId: r.out_tenant_id, objectKey: r.out_object_key }));
}

// F-18a: files offered to a robot (design §2, §5) -----------------------------

export type DeliveryFileLookup =
  { status: "ok"; bytes: Buffer } | { status: "not_offered" } | { status: "closed" };

/**
 * The bytes of a file a delivery offered to the calling robot, by its SHA-256:
 * `not_offered` when no delivery of this robot names that hash, `closed` when
 * the delivery was already answered or expired. Reads only.
 */
export async function deliveryFileOpen(
  core: CoreDb,
  s: Scope,
  a: { deliveryId: string; sha256: Buffer },
): Promise<DeliveryFileLookup> {
  return inTx(core, s, async (q) => {
    const hex = a.sha256.toString("hex");
    const rows = await q.query<{ state: string }>(
      `SELECT state FROM app.deliveries
       WHERE tenant_id = $1 AND id = $2 AND robot_id = $3
         AND files @> jsonb_build_array(jsonb_build_object('sha256', $4::text))`,
      [s.tenantId, a.deliveryId, s.robotId, hex],
    );
    const d = rows[0];
    if (d === undefined) return { status: "not_offered" };
    if (d.state !== "offered") return { status: "closed" };
    const files = await q.query<{ bytes: Buffer }>(
      "SELECT bytes FROM app.delivery_files WHERE tenant_id = $1 AND sha256 = $2",
      [s.tenantId, a.sha256],
    );
    const f = files[0];
    return f === undefined ? { status: "not_offered" } : { status: "ok", bytes: f.bytes };
  });
}
