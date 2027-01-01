// Synthetic test data (CLAUDE.md §5.2): the signing key, the robot IDs and the file bytes.
// The delivery side of the simulated robot (F-18a design §9) against the test
// ingest server's Ingest.Fetch: each refusal the shim gives, the WRITTEN path,
// a repeated offer answered the same, and the legacy mission format it runs.
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DeliveryFileRole,
  DeliveryManifest,
  DeliveryRejectReason,
  DeliveryState,
  type DeliveryOffer,
} from "@humanagi/proto";
import { DeliveryHandler, fetchFile, loadSigningKey } from "./delivery.js";
import { missionFile } from "./robot.js";
import { TestIngestServer } from "./testing/ingest.js";
import { ingestClient } from "./upload.js";
import { ROBOT_ID, ROBOT_IDS, robotFiles, SERVER } from "./test/helpers.js";

const sha = (b: Uint8Array): Buffer => createHash("sha256").update(b).digest();

function testKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = new Uint8Array(publicKey.export({ format: "der", type: "spki" }).subarray(12));
  const keyId = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return { raw, keyId, sign: (m: Uint8Array) => new Uint8Array(sign(null, m, privateKey)) };
}

const MISSION = Buffer.from(
  JSON.stringify({
    mission_id: "m",
    mission_name: "humanagi-m-test.json",
    mission_steps: [
      { action: "stand_up" },
      { action: "navigate", target_node_id: 4 },
      { action: "measure" },
      { action: "navigate", target_node_id: 0 },
      { action: "stand_down" },
    ],
  }),
);
const GRAPH = Buffer.from(JSON.stringify({ synthetic: true }));

let server: TestIngestServer;
let port: number;
const key = testKey();

beforeEach(async () => {
  server = new TestIngestServer(SERVER);
  port = await server.listen();
});

afterEach(async () => {
  await server.close();
});

function offerFor(
  robotId = ROBOT_ID,
  opts: { keyId?: string; signer?: (m: Uint8Array) => Uint8Array; deliveryId?: string } = {},
): { offer: DeliveryOffer; deliveryId: string } {
  const deliveryId = opts.deliveryId ?? randomUUID();
  const manifest = DeliveryManifest.encode({
    deliveryId,
    runId: randomUUID(),
    robotId,
    files: [
      {
        role: DeliveryFileRole.DELIVERY_FILE_ROLE_MISSION,
        name: "humanagi-m-test.json",
        size: BigInt(MISSION.length),
        sha256: sha(MISSION),
      },
      {
        role: DeliveryFileRole.DELIVERY_FILE_ROLE_GRAPH,
        name: "humanagi-g-test.json",
        size: BigInt(GRAPH.length),
        sha256: sha(GRAPH),
      },
    ],
  }).finish();
  return {
    deliveryId,
    offer: {
      manifest,
      signature: (opts.signer ?? key.sign)(manifest),
      keyId: opts.keyId ?? key.keyId,
    },
  };
}

const handler = () =>
  new DeliveryHandler(ROBOT_ID, {
    keys: { [key.keyId]: key.raw },
    registry: [],
    ingest: () => ingestClient(`localhost:${port}`, robotFiles(), "localhost"),
  });

describe("DeliveryHandler", () => {
  it("fetches, checks and holds the files, and answers WRITTEN", async () => {
    const { offer, deliveryId } = offerFor();
    server.offer(deliveryId, ROBOT_ID, [MISSION, GRAPH]);
    const h = handler();
    const { ack, missions } = await h.handle(offer);
    expect(ack.state).toBe(DeliveryState.DELIVERY_STATE_WRITTEN);
    expect(missions).toEqual([{ name: "humanagi-m-test.json", content: MISSION.toString() }]);
    expect(h.graphs.get("humanagi-g-test.json")).toEqual(GRAPH);
    expect(server.fetches).toHaveLength(2);
  });

  it("answers a repeated offer with the same answer, without fetching again", async () => {
    const { offer, deliveryId } = offerFor();
    server.offer(deliveryId, ROBOT_ID, [MISSION, GRAPH]);
    const h = handler();
    const first = await h.handle(offer);
    const again = await h.handle(offer);
    expect(again.ack).toEqual(first.ack);
    expect(again.missions).toEqual([]);
    expect(server.fetches).toHaveLength(2);
  });

  it("refuses an unknown key, a bad signature and another robot's offer before fetching", async () => {
    const h = handler();
    const other = testKey();
    const unknown = await h.handle(
      offerFor(ROBOT_ID, { keyId: other.keyId, signer: other.sign }).offer,
    );
    expect(unknown.ack.rejectReason).toBe(DeliveryRejectReason.DELIVERY_REJECT_REASON_UNKNOWN_KEY);
    const forged = await h.handle(offerFor(ROBOT_ID, { signer: other.sign }).offer);
    expect(forged.ack.rejectReason).toBe(DeliveryRejectReason.DELIVERY_REJECT_REASON_BAD_SIGNATURE);
    const wrong = await h.handle(offerFor(ROBOT_IDS[1] ?? randomUUID()).offer);
    expect(wrong.ack.rejectReason).toBe(DeliveryRejectReason.DELIVERY_REJECT_REASON_WRONG_ROBOT);
    for (const r of [unknown, forged, wrong]) {
      expect(r.ack.state).toBe(DeliveryState.DELIVERY_STATE_REJECTED);
    }
    expect(server.fetches).toHaveLength(0);
  });

  it("refuses when a file cannot be fetched or its bytes differ from the manifest", async () => {
    const h = handler();
    const missing = offerFor();
    const failed = await h.handle(missing.offer);
    expect(failed.ack.rejectReason).toBe(DeliveryRejectReason.DELIVERY_REJECT_REASON_FETCH_FAILED);

    const changed = offerFor();
    server.offer(
      changed.deliveryId,
      ROBOT_ID,
      [MISSION, GRAPH],
      new Map([[sha(GRAPH).toString("hex"), Buffer.from("other")]]),
    );
    const mismatch = await h.handle(changed.offer);
    expect(mismatch.ack.rejectReason).toBe(
      DeliveryRejectReason.DELIVERY_REJECT_REASON_HASH_MISMATCH,
    );
    expect(mismatch.missions).toEqual([]);
  });

  it("fetches a file larger than one chunk", async () => {
    const big = Buffer.alloc(1024 * 1024 + 7, 3);
    const deliveryId = randomUUID();
    server.offer(deliveryId, ROBOT_ID, [big]);
    const data = await fetchFile(
      ingestClient(`localhost:${port}`, robotFiles(), "localhost"),
      deliveryId,
      sha(big),
    );
    expect(data.equals(big)).toBe(true);
  });
});

describe("loadSigningKey", () => {
  it("reads an Ed25519 public key PEM into its key ID and raw key", () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const raw = new Uint8Array(publicKey.export({ format: "der", type: "spki" }).subarray(12));
    const keyId = createHash("sha256").update(raw).digest("hex").slice(0, 16);
    const pem = publicKey.export({ format: "pem", type: "spki" }).toString();
    expect(loadSigningKey(pem)).toEqual({ [keyId]: raw });
  });

  it("refuses a key that is not Ed25519", () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = publicKey.export({ format: "pem", type: "spki" }).toString();
    expect(() => loadSigningKey(pem)).toThrow(/not an Ed25519/);
  });
});

describe("missionFile", () => {
  it("reads the navigate nodes of the legacy mission format", () => {
    expect(
      missionFile({ name: "humanagi-m-test.json", content: MISSION.toString() }).nodes,
    ).toEqual([4, 0]);
  });
});
