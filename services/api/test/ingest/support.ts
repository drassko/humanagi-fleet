// Support for the ingest stack tests (F-12 plan P4): run by the ingest-test
// container on the internal and robot-edge networks, against the real ingest,
// PostgreSQL and object store. Dev and CI only. Robots and their certificates
// come from the link tests' support (signer core, dev robot CA); each robot
// gets a kit with a visual unit (synthetic serials). The Docker socket and the
// shared ingest-fault volume control the stack; object storage is read through
// the S3 API, as ingest does.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { Agent } from "node:https";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { IngestClient } from "@humanagi/proto";
import {
  ManifestBuilder,
  MemoryFileStore,
  robotCredentials,
  sendFile,
  Uploader,
  type SendOptions,
  type UploaderOptions,
} from "@humanagi/robot-sim";
import type { FileEntry } from "@humanagi/shared/manifest";
import { syntheticBytes } from "@humanagi/robot-sim/payloads";
import {
  clients,
  containerOf,
  seedFleet,
  sleep,
  until,
  type Clients,
  type Fleet,
  type LinkRobot,
} from "../link/support.js";
import {
  assignKit,
  attachKit,
  ensureLaunchCatalogue,
  seedVisualKit,
} from "../db/support/sensors.js";

export { clients, sleep, until, type Clients, type Fleet, type LinkRobot };
export { certificatesChanged, docker, issueFor } from "../link/support.js";

export const INGEST = process.env["INGEST_TARGET"] ?? "ingest:8444";
const FAULT_FILE = process.env["INGEST_FAULT_FILE"] ?? "/run/ingest-fault/point";
const BUCKET = process.env["S3_BUCKET"] ?? "humanagi";

/** A fresh tenant with `count` A2-W robots, each with a current certificate and a visual kit. */
export async function seedUploadFleet(c: Clients, count: number, label: string): Promise<Fleet> {
  const fleet = await seedFleet(c, count, label);
  await ensureLaunchCatalogue(c.superuser);
  for (const r of fleet.robots) {
    const assignment = await assignKit(
      c.platform,
      await seedVisualKit(c.superuser),
      fleet.tenantId,
    );
    await attachKit(
      c.db,
      {
        tenantId: fleet.tenantId,
        siteId: fleet.siteId,
        robotId: r.robotId,
        personId: fleet.personId,
      },
      assignment,
    );
  }
  for (const r of fleet.robots) await ingestAccepts(r);
  return fleet;
}

/** A gRPC client of ingest on the robot's certificate. */
export function ingestClient(r: LinkRobot): IngestClient {
  return new IngestClient(INGEST, robotCredentials(r.files), {
    "grpc.ssl_target_name_override": "ingest",
    "grpc.default_authority": "ingest",
  });
}

/** The simulator's uploader for a robot, against the real ingest. */
export function uploader(
  r: LinkRobot,
  opts: Partial<UploaderOptions> = {},
): { up: Uploader; store: MemoryFileStore } {
  const store = new MemoryFileStore();
  const up = new Uploader({
    target: INGEST,
    serverName: "ingest",
    ...r.files,
    store,
    retryMinMs: 200,
    retryMaxMs: 2_000,
    notAttachedRetryMs: 2_000,
    log: () => undefined,
    ...opts,
  });
  return { up, store };
}

/** One file on one stream, as sendFile does, on the robot's certificate. */
export function send(r: LinkRobot, o: Omit<SendOptions, "chunkBytes"> & { chunkBytes?: number }) {
  return sendFile(ingestClient(r), { chunkBytes: 1024 * 1024, ...o });
}

/** A manifest file entry for `data` (synthetic). */
export function entry(fileId: string, data: Buffer, slot = "visual"): Omit<FileEntry, "kind"> {
  return {
    file_id: fileId,
    slot,
    output: "image",
    poi: "1",
    task: null,
    // Fixed, so the same entry built twice is the same entry (§2 compares every field).
    captured_at: "2026-12-19T10:00:00.000Z",
    pose: null,
    size: data.length,
    sha256: sha256Hex(data),
    metadata: {},
  };
}

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Sends a manifest built with `build`; returns the outcome and the builder. */
export async function sendManifest(
  r: LinkRobot,
  runId: string,
  build: (b: ManifestBuilder) => void,
  builder = new ManifestBuilder(runId),
) {
  build(builder);
  const m = builder.pending();
  if (!m) throw new Error("no manifest to send");
  const outcome = await send(r, { runId, fileId: m.fileId, data: m.bytes, startIndex: 0 });
  if (outcome.kind === "verified") builder.markAccepted(m);
  return { outcome, builder, fileId: m.fileId };
}

/** Waits until an uploader has nothing left to do. */
export const settled = (up: Uploader, ms = 60_000): Promise<number> => until(() => up.idle, ms);

// --- object storage, through the S3 API ------------------------------------------

export function s3(): S3Client {
  return new S3Client({
    endpoint: process.env["S3_ENDPOINT"] ?? "https://objectstore:9000",
    region: "us-east-1",
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env["S3_ACCESS_KEY"] ?? "",
      secretAccessKey: process.env["S3_SECRET_KEY"] ?? "",
    },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    requestHandler: {
      httpsAgent: new Agent({
        ca: readFileSync(process.env["CA_FILE"] ?? "/etc/humanagi/tls/ca.pem"),
        minVersion: "TLSv1.3",
      }),
    },
  });
}

export async function keys(client: S3Client, prefix: string): Promise<string[]> {
  const out: string[] = [];
  let token: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({
        Bucket: BUCKET,
        Prefix: prefix,
        ...(token ? { ContinuationToken: token } : {}),
      }),
    );
    for (const o of page.Contents ?? []) if (o.Key) out.push(o.Key);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return out;
}

export async function getObject(
  client: S3Client,
  key: string,
): Promise<{ body: Buffer; type: string | undefined }> {
  const out = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  const parts: Buffer[] = [];
  for await (const p of out.Body as AsyncIterable<Uint8Array>) parts.push(Buffer.from(p));
  return { body: Buffer.concat(parts), type: out.ContentType };
}

export async function putObject(client: S3Client, key: string, body: Buffer): Promise<void> {
  await client.send(
    new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: body, ContentLength: body.length }),
  );
}

export async function exists(client: S3Client, key: string): Promise<boolean> {
  try {
    await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return true;
  } catch {
    return false;
  }
}

export async function deleteObject(client: S3Client, key: string): Promise<void> {
  await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
}

// --- the database, read as the superuser -------------------------------------------

export interface CaptureRow {
  id: string;
  state: string;
  object_key: string;
  content_type: string;
  run_id: string;
}

export async function captureRow(
  c: Clients,
  robotId: string,
  robotRunId: string,
  fileId: string,
): Promise<CaptureRow | undefined> {
  const r = await c.superuser.query<CaptureRow>(
    `SELECT c.id, c.state, c.object_key, c.content_type, c.run_id FROM app.captures c
     JOIN app.mission_runs m ON m.id = c.run_id
     WHERE m.robot_id = $1 AND m.robot_run_id = $2 AND c.file_id = $3`,
    [robotId, robotRunId, fileId],
  );
  return r.rows[0];
}

export async function runRow(
  c: Clients,
  robotId: string,
  robotRunId: string,
): Promise<{ id: string; data_status: string; final_manifest_sha256: Buffer | null } | undefined> {
  const r = await c.superuser.query<{
    id: string;
    data_status: string;
    final_manifest_sha256: Buffer | null;
  }>(
    "SELECT id, data_status, final_manifest_sha256 FROM app.mission_runs WHERE robot_id = $1 AND robot_run_id = $2",
    [robotId, robotRunId],
  );
  return r.rows[0];
}

export async function readyRows(c: Clients, captureId: string): Promise<number> {
  const r = await c.superuser.query<{ n: string }>(
    "SELECT count(*) AS n FROM app.analysis_ready WHERE capture_id = $1",
    [captureId],
  );
  return Number(r.rows[0]?.n ?? 0);
}

export async function refusals(
  c: Clients,
  robotId: string,
): Promise<{ file_id: string; reason: string }[]> {
  const r = await c.superuser.query<{ file_id: string; reason: string }>(
    "SELECT file_id, reason FROM app.upload_refusals WHERE robot_id = $1 ORDER BY first_at",
    [robotId],
  );
  return r.rows;
}

/** Ends a robot's current certificate, as F-07's revoke does. */
export async function revoke(c: Clients, robotId: string): Promise<void> {
  await c.superuser.query(
    `WITH ended AS (
       UPDATE app.robot_certificates SET ended_at = now(), end_reason = 'revoked'
       WHERE robot_id = $1 AND ended_at IS NULL RETURNING robot_id)
     UPDATE app.robots SET current_certificate_id = NULL WHERE id = $1`,
    [robotId],
  );
}

// --- ingest's container: faults, health and logs (tools profile only) -------------

function inspect(format: string): string {
  return execFileSync("docker", ["inspect", "-f", format, containerOf("ingest", true)])
    .toString()
    .trim();
}

export const restartCount = (): number => Number(inspect("{{.RestartCount}}"));

/**
 * Waits until ingest is running and ready. Docker's health status alone is not
 * enough: it turns unhealthy only after 20 failed checks (about 100 s). The
 * readiness file says ready only with a fresh certificate list and a reachable
 * bucket, and only a file written after this wait began counts, so one written
 * before an outage cannot answer for after it.
 */
export async function ingestHealthy(ms = 90_000): Promise<void> {
  const since = Date.now();
  await until(() => {
    try {
      if (inspect("{{.State.Running}} {{.State.Health.Status}}") !== "true healthy") return false;
      const ready = JSON.parse(
        execFileSync("docker", ["exec", containerOf("ingest"), "cat", "/tmp/ready"]).toString(),
      ) as { ready?: boolean; at?: number };
      return ready.ready === true && Number(ready.at) >= since;
    } catch {
      return false;
    }
  }, ms);
}

/**
 * Waits until ingest accepts the robot's certificate. A robot seeded while
 * ingest's live-event listener is still reconnecting (after an outage) is
 * known only at the next reload, at most 30 s later. The probe names a run ID
 * that isn't a UUID: an accepted stream answers UNKNOWN_RUN (recorded as a
 * refusal of run "probe"), a refused one is closed.
 */
export async function ingestAccepts(r: LinkRobot, ms = 60_000): Promise<void> {
  await until(async () => {
    const outcome = await send(r, {
      runId: "probe",
      fileId: "probe",
      data: Buffer.from("probe"),
      startIndex: 0,
    });
    if (outcome.kind === "rejected") return true;
    await sleep(1_000);
    return false;
  }, ms);
}

/**
 * Arms a fault point (plan P4, fault.ts): ingest exits there at its next pass.
 * Returns a function that waits for the exit and the restart, and disarms it.
 */
export function armFault(
  point: "exit-after-staging" | "exit-after-readback" | "exit-after-commit",
) {
  const before = restartCount();
  writeFileSync(FAULT_FILE, point);
  return async (): Promise<void> => {
    try {
      await until(() => restartCount() > before, 60_000);
    } finally {
      rmSync(FAULT_FILE, { force: true });
    }
    await ingestHealthy();
  };
}

/** Clears a fault left armed by a failed test. */
export function disarm(): void {
  rmSync(FAULT_FILE, { force: true });
}

/** ingest's log lines since `sinceIso`, parsed. */
export function ingestLogs(sinceIso: string): Record<string, unknown>[] {
  const out = execFileSync("docker", ["logs", "--since", sinceIso, containerOf("ingest")], {
    maxBuffer: 64 * 1024 * 1024,
  }).toString();
  return out
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** Synthetic payloads (robot-sim's fixtures, CLAUDE.md §5.2). */
export { MIB } from "@humanagi/robot-sim/payloads";
export const payload = (size: number, seed = 1): Buffer => Buffer.from(syntheticBytes(size, seed));

/** The gRPC status codes the tests expect (api itself has no gRPC dependency). */
export const GRPC = { UNAVAILABLE: 14, UNAUTHENTICATED: 16 } as const;

export const newRunId = (): string => randomUUID();
export { sleep as wait };
