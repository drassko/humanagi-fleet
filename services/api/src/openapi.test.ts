/**
 * The OpenAPI document equals the committed snapshot (F-04, plan item 28;
 * CLAUDE.md §21). CI's `oasdiff breaking` compares the snapshot with main's
 * (rule 18). After a deliberate contract change, regenerate it with
 * `pnpm --filter @humanagi/api openapi:update` and review the diff.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import { describe, expect, it } from "vitest";
import { buildServer } from "./server.js";
import { FakeDb, FakeOidc, TEST_AUTH } from "./testing/fakes.js";

const SNAPSHOT = new URL("../openapi/v1.json", import.meta.url);

describe("OpenAPI snapshot", () => {
  it("the generated document equals services/api/openapi/v1.json", async () => {
    const app = await buildServer({
      config: { nodeEnv: "production", auth: TEST_AUTH },
      db: new FakeDb(),
      oidc: new FakeOidc(),
      logger: createLogger("api", new Writable({ write: (_c, _e, cb) => cb() })),
    });
    try {
      await app.ready();
      const generated = JSON.parse(JSON.stringify(app.swagger())) as unknown;
      if (process.env["UPDATE_OPENAPI"] === "1") {
        writeFileSync(SNAPSHOT, `${JSON.stringify(generated, null, 2)}\n`);
      }
      expect(generated).toEqual(JSON.parse(readFileSync(SNAPSHOT, "utf8")));
    } finally {
      await app.close();
    }
  });
});
