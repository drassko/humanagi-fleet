import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CHUNK_ACK_REASON_EXAMPLES,
  EXAMPLES,
  HELLO_ENVELOPE_BIN,
  TEST_KEY_ID,
  TEST_PUBLIC_KEY,
  signedTestOffer,
  STATE_WITHOUT_LINK_BIN,
  helloEnvelope,
} from "./examples.js";
import {
  AgentKind,
  ChunkAck,
  ChunkRejectReason,
  chunkRejectReasonToJSON,
  DeliveryOffer,
  Envelope,
  MissionProgress,
  StateSnapshot,
} from "./index.js";

const PROTO_DIR = new URL("../humanagi/robot/v1/", import.meta.url);

/** Every message name declared in the .proto files. */
function declaredMessages(): string[] {
  return readdirSync(PROTO_DIR)
    .filter((file) => file.endsWith(".proto"))
    .flatMap((file) =>
      [...readFileSync(new URL(file, PROTO_DIR), "utf8").matchAll(/^message (\w+)/gm)].map(
        (m) => m[1] ?? "",
      ),
    )
    .sort();
}

describe("humanagi.robot.v1 round trips", () => {
  it("has one example for every message in the .proto files", () => {
    expect(Object.keys(EXAMPLES).sort()).toEqual(declaredMessages());
  });

  it.each(Object.entries(EXAMPLES))(
    "%s encodes and decodes unchanged",
    (_name, { codec, value }) => {
      const bytes = codec.encode(value).finish();
      expect(codec.decode(bytes)).toEqual(value);
    },
  );

  it.each(Object.entries(EXAMPLES))("%s survives canonical JSON", (_name, { codec, value }) => {
    expect(codec.fromJSON(JSON.parse(JSON.stringify(codec.toJSON(value))))).toEqual(value);
  });
});

describe("the shared Hello fixture", () => {
  it("is a whole Envelope carrying a Hello from the simulator", () => {
    const envelope = helloEnvelope();
    expect(envelope.seq).toBe(1n);
    expect(envelope.schema).toBe("humanagi.robot.v1");
    expect(envelope.hello?.agentKind).toBe(AgentKind.AGENT_KIND_SIMULATOR);
    expect(envelope.hello?.supportedCommands).toHaveLength(7);
  });

  it("matches the committed hello-envelope.bin", () => {
    const bytes = Envelope.encode(helloEnvelope()).finish();
    if (process.env["UPDATE_FIXTURES"] === "1") {
      writeFileSync(HELLO_ENVELOPE_BIN, bytes);
    }
    expect(existsSync(HELLO_ENVELOPE_BIN), "run UPDATE_FIXTURES=1 pnpm test to write it").toBe(
      true,
    );
    expect(new Uint8Array(readFileSync(HELLO_ENVELOPE_BIN))).toEqual(bytes);
  });
});

// F-08: LinkInfo (StateSnapshot field 15) is additive within v1 (rule 18).
describe("a StateSnapshot from a robot that predates LinkInfo", () => {
  it("decodes with link unset, every other field intact", () => {
    // Encoded by the code generated from the .proto files before field 15.
    const decoded = StateSnapshot.decode(new Uint8Array(readFileSync(STATE_WITHOUT_LINK_BIN)));
    expect(decoded.link).toBeUndefined();
    const expected = EXAMPLES["StateSnapshot"]?.value as StateSnapshot;
    expect({ ...decoded, link: undefined }).toEqual({ ...expected, link: undefined });
  });
});

// F-12: reasons 8–11 are additive within v1 (rule 18); numbers are never reused.
describe("the ChunkRejectReason values added by F-12", () => {
  it.each(CHUNK_ACK_REASON_EXAMPLES)(
    "$name is $number and round-trips",
    ({ name, number, value }) => {
      expect(chunkRejectReasonToJSON(number as ChunkRejectReason)).toBe(name);
      const decoded = ChunkAck.decode(ChunkAck.encode(value).finish());
      expect(decoded.rejectReason).toBe(number);
      expect(ChunkAck.toJSON(decoded)).toMatchObject({ rejectReason: name });
    },
  );
});

// F-18a: fixtures for the delivery bodies (compatibility, CLAUDE.md §5.3) and
// one offer signed with a synthetic test key, which the shim's Python tests
// verify (edge/shim/tests/unit/test_keys.py): the signature is over the
// manifest bytes exactly as sent, never a re-encoding (R12).
describe("the F-18a delivery fixtures", () => {
  const fixture = (name: string): URL => new URL(`../fixtures/synthetic/${name}`, import.meta.url);
  const check = (name: string, bytes: Uint8Array): void => {
    if (process.env["UPDATE_FIXTURES"] === "1") writeFileSync(fixture(name), bytes);
    expect(existsSync(fixture(name)), "run UPDATE_FIXTURES=1 pnpm test to write it").toBe(true);
    expect(new Uint8Array(readFileSync(fixture(name)))).toEqual(bytes);
  };

  it.each([
    ["map-registry.bin", "MapRegistry"],
    ["delivery-ack.bin", "DeliveryAck"],
  ])("%s matches the %s example", (file, name) => {
    const { codec, value } = EXAMPLES[name] as {
      codec: { encode(v: unknown): { finish(): Uint8Array } };
      value: unknown;
    };
    check(file, codec.encode(value).finish());
  });

  it("delivery-offer.bin is signed over the manifest bytes with the test key", () => {
    const offer = signedTestOffer();
    check("delivery-offer.bin", DeliveryOffer.encode(offer).finish());
    const decoded = DeliveryOffer.decode(
      new Uint8Array(readFileSync(fixture("delivery-offer.bin"))),
    );
    expect(verify(null, decoded.manifest, TEST_PUBLIC_KEY, decoded.signature)).toBe(true);
    expect(decoded.keyId).toBe(TEST_KEY_ID);
    const flipped = new Uint8Array(decoded.manifest);
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    expect(verify(null, flipped, TEST_PUBLIC_KEY, decoded.signature)).toBe(false);
  });
});

// F-18b: MissionProgress.completed_steps (7) and total_steps (8) are additive and optional.
describe("MissionProgress step fields (F-18b §7)", () => {
  it("decodes bytes without them (an older robot) as absent, not 0", () => {
    // Field 1 = 3, field 2 = 9: what an older robot sends.
    const old = MissionProgress.decode(new Uint8Array([0x08, 0x03, 0x10, 0x09]));
    expect(old.reachedWaypoints).toBe(3);
    expect(old.completedSteps).toBeUndefined();
    expect(old.totalSteps).toBeUndefined();
  });

  it("round-trips them, and keeps 0 when sent", () => {
    const bytes = MissionProgress.encode(
      MissionProgress.fromPartial({ completedSteps: 0, totalSteps: 60 }),
    ).finish();
    // Tag 7 varint (0x38) with 0, tag 8 varint (0x40) with 60: present on the wire.
    expect([...bytes]).toEqual([0x38, 0x00, 0x40, 60]);
    const back = MissionProgress.decode(bytes);
    expect(back.completedSteps).toBe(0);
    expect(back.totalSteps).toBe(60);
    expect(back.totalWaypoints).toBe(0);
  });

  it("is skipped by a reader that does not know it (an unknown field number)", () => {
    // Field 9, unknown to v1's MissionProgress today, between known ones.
    const read = MissionProgress.decode(new Uint8Array([0x08, 0x02, 0x48, 0x07, 0x10, 0x05]));
    expect(read.reachedWaypoints).toBe(2);
    expect(read.totalWaypoints).toBe(5);
  });
});
