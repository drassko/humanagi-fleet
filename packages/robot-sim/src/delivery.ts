/**
 * The simulated robot's delivery side (F-18a design §9): what the shim does on a
 * real robot. It verifies an offer's signature over the manifest bytes as
 * received with a key it was seeded with, checks the robot ID, fetches each
 * file with Ingest.Fetch, checks sizes and hashes, and then holds the files: a
 * mission file joins the inventory (so a dispatch can name it), a graph file is
 * kept by name. Each delivery is answered once; a repeated offer gets the same
 * answer (R12).
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  DeliveryAck,
  DeliveryFileRole,
  DeliveryManifest,
  DeliveryRejectReason,
  DeliveryState,
  type DeliveryOffer,
  type IngestClient,
  type MapRegistryEntry,
} from "@humanagi/proto";

/** How the simulated robot takes deliveries. */
export interface SimDelivery {
  /** The platform signing keys it holds: key ID → raw 32-byte Ed25519 public key. */
  keys: Record<string, Uint8Array>;
  /** The map registry it reports (synthetic in tests). */
  registry: MapRegistryEntry[];
  /** The ingest client it fetches with (its own certificate). */
  ingest: () => IngestClient;
}

const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

/**
 * A platform signing key from its SPKI PEM public half (dev: the key
 * `dev-signing-key.sh` wrote): key ID → raw 32-byte key, the key ID being the
 * first 16 hex characters of SHA-256 of the raw key.
 */
export function loadSigningKey(pem: string): Record<string, Uint8Array> {
  const der = createPublicKey(pem).export({ format: "der", type: "spki" });
  if (
    der.length !== SPKI_ED25519.length + 32 ||
    !der.subarray(0, SPKI_ED25519.length).equals(SPKI_ED25519)
  ) {
    throw new Error("the signing key is not an Ed25519 public key");
  }
  const raw = new Uint8Array(der.subarray(SPKI_ED25519.length));
  return { [createHash("sha256").update(raw).digest("hex").slice(0, 16)]: raw };
}

/** Fetches one file by hash; rejects on any failure. */
export function fetchFile(
  client: IngestClient,
  deliveryId: string,
  sha256: Uint8Array,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    const call = client.fetch({ deliveryId, sha256, fromIndex: 0 });
    call.on("data", (chunk: { data: Uint8Array; sha256: Uint8Array; last: boolean }) => {
      const data = Buffer.from(chunk.data);
      if (!createHash("sha256").update(data).digest().equals(Buffer.from(chunk.sha256))) {
        call.cancel();
        reject(new Error("chunk hash mismatch"));
        return;
      }
      parts.push(data);
    });
    call.on("error", reject);
    call.on("end", () => resolve(Buffer.concat(parts)));
  });
}

export interface Delivered {
  ack: DeliveryAck;
  /** Mission files now held, by name. */
  missions: { name: string; content: string }[];
}

export class DeliveryHandler {
  private readonly answers = new Map<string, DeliveryAck>();
  readonly graphs = new Map<string, Buffer>();

  constructor(
    private readonly robotId: string,
    private readonly o: SimDelivery,
  ) {}

  get keyIds(): string[] {
    return Object.keys(this.o.keys).sort().slice(0, 2);
  }

  get registry(): MapRegistryEntry[] {
    return this.o.registry;
  }

  private rejected(deliveryId: string, reason: DeliveryRejectReason): DeliveryAck {
    const ack = { deliveryId, state: DeliveryState.DELIVERY_STATE_REJECTED, rejectReason: reason };
    if (deliveryId) this.answers.set(deliveryId, ack);
    return ack;
  }

  async handle(offer: DeliveryOffer): Promise<Delivered> {
    let manifest: DeliveryManifest;
    try {
      manifest = DeliveryManifest.decode(offer.manifest);
    } catch {
      return {
        ack: this.rejected("", DeliveryRejectReason.DELIVERY_REJECT_REASON_BAD_SIGNATURE),
        missions: [],
      };
    }
    const remembered = this.answers.get(manifest.deliveryId);
    if (remembered) return { ack: remembered, missions: [] };
    const raw = this.o.keys[offer.keyId];
    if (raw === undefined) {
      return {
        ack: this.rejected(
          manifest.deliveryId,
          DeliveryRejectReason.DELIVERY_REJECT_REASON_UNKNOWN_KEY,
        ),
        missions: [],
      };
    }
    const key = createPublicKey({
      key: Buffer.concat([SPKI_ED25519, Buffer.from(raw)]),
      format: "der",
      type: "spki",
    });
    if (!verify(null, offer.manifest, key, offer.signature)) {
      return {
        ack: this.rejected(
          manifest.deliveryId,
          DeliveryRejectReason.DELIVERY_REJECT_REASON_BAD_SIGNATURE,
        ),
        missions: [],
      };
    }
    if (manifest.robotId !== this.robotId) {
      return {
        ack: this.rejected(
          manifest.deliveryId,
          DeliveryRejectReason.DELIVERY_REJECT_REASON_WRONG_ROBOT,
        ),
        missions: [],
      };
    }
    const held: { role: DeliveryFileRole; name: string; data: Buffer }[] = [];
    for (const f of manifest.files) {
      let data: Buffer;
      try {
        data = await fetchFile(this.o.ingest(), manifest.deliveryId, f.sha256);
      } catch {
        return {
          ack: this.rejected(
            manifest.deliveryId,
            DeliveryRejectReason.DELIVERY_REJECT_REASON_FETCH_FAILED,
          ),
          missions: [],
        };
      }
      if (
        BigInt(data.length) !== f.size ||
        !createHash("sha256").update(data).digest().equals(Buffer.from(f.sha256))
      ) {
        return {
          ack: this.rejected(
            manifest.deliveryId,
            DeliveryRejectReason.DELIVERY_REJECT_REASON_HASH_MISMATCH,
          ),
          missions: [],
        };
      }
      held.push({ role: f.role, name: f.name, data });
    }
    const missions: { name: string; content: string }[] = [];
    for (const h of held) {
      if (h.role === DeliveryFileRole.DELIVERY_FILE_ROLE_MISSION) {
        missions.push({ name: h.name, content: h.data.toString("utf8") });
      } else {
        this.graphs.set(h.name, h.data);
      }
    }
    const ack: DeliveryAck = {
      deliveryId: manifest.deliveryId,
      state: DeliveryState.DELIVERY_STATE_WRITTEN,
      rejectReason: DeliveryRejectReason.DELIVERY_REJECT_REASON_UNSPECIFIED,
    };
    this.answers.set(manifest.deliveryId, ack);
    return { ack, missions };
  }
}

export { DeliveryAck };
