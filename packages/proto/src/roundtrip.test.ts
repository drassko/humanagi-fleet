import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EXAMPLES, HELLO_ENVELOPE_BIN, helloEnvelope } from "./examples.js";
import { AgentKind, Envelope } from "./index.js";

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
