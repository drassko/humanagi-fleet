// Synthetic test data (CLAUDE.md §5.2): a site and robot under the stack's synthetic tenant; not real data.
/**
 * Robot enrollment end to end on the dev stack (F-07, plan item 37): the
 * signed-in tenant admin registers a robot and issues a token; the test client
 * (packages/robot-identity, the contract F-33's field client follows) fetches
 * the robot CA from Nginx's robot hostname, checks it against the token's pin,
 * and enrolls. A changed pin stops before the enrollment call; the console
 * hostname does not serve enrollment.
 */
import type { LookupFunction } from "node:net";
import {
  decodeEnrollmentToken,
  encodeEnrollmentToken,
  robotIdentity,
} from "@humanagi/robot-identity";
import { EnrollError, enrollForTest } from "@humanagi/robot-identity/testing";
import { expect, test, type Page } from "@playwright/test";
import { statePath } from "./stack";

test.use({ storageState: statePath("tenantAdmin") });

/** The robot hostname resolves to this machine, as an /etc/hosts line would make it. */
const lookup = ((_host: string, opts: unknown, cb?: unknown) => {
  const done = (typeof opts === "function" ? opts : cb) as (...a: unknown[]) => void;
  if (typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all) {
    done(null, [{ address: "127.0.0.1", family: 4 }]);
  } else done(null, "127.0.0.1", 4);
}) as LookupFunction;

async function api<T>(
  page: Page,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: T }> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const me = (await (await fetch("/v1/me")).json()) as { tenant: { id: string } };
      const response = await fetch(path, {
        method,
        // As the console's own client: a content type only with a body.
        headers: {
          "X-HF-Context": `tenant:${me.tenant.id}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, json: (text === "" ? null : JSON.parse(text)) as T };
    },
    { method, path, body },
  );
}

test("a robot enrolls through the robot hostname, then is revoked", async ({ page }) => {
  await page.goto("/");
  const tag = Date.now().toString(36);
  const site = await api<{ id: string }>(page, "POST", "/v1/sites", {
    name: `Robots ${tag}`,
    timezone: "UTC",
  });
  expect(site.status).toBe(201);
  const models = await api<{ id: string; code: string }[]>(page, "GET", "/v1/robot-models");
  const modelId = models.json.find((m) => m.code === "A2-W")?.id;
  const robot = await api<{ id: string }>(page, "POST", `/v1/sites/${site.json.id}/robots`, {
    name: `Q-${tag}`,
    modelId,
    hardwareSerial: `SN-${tag}`,
    role: "inspection",
  });
  expect(robot.status).toBe(201);
  const robotUrl = `/v1/sites/${site.json.id}/robots/${robot.json.id}`;

  // A token whose pin names another CA: the client stops before enrolling, and the token stays unused.
  const first = await api<{ token: string }>(page, "POST", `${robotUrl}/enrollment-token`);
  expect(first.status).toBe(201);
  const decoded = decodeEnrollmentToken(first.json.token);
  const wrongPin = encodeEnrollmentToken({
    ...decoded,
    pin: Buffer.alloc(32, 1).toString("base64url"),
  });
  await expect(enrollForTest({ token: wrongPin, lookup })).rejects.toBeInstanceOf(EnrollError);
  expect(
    (await api<{ certificateState: string }>(page, "GET", robotUrl)).json.certificateState,
  ).toBe("token_issued");

  // The real token enrolls.
  const result = await enrollForTest({ token: first.json.token, lookup });
  expect(result.robot.id).toBe(robot.json.id);
  // The identity robot-link will read from the certificate (the parser robot-sim uses).
  expect(robotIdentity(result.certificatePem)).toEqual({
    tenantId: decoded.tenantId,
    robotId: robot.json.id,
  });
  const enrolled = await api<{ certificateState: string; notAfter: string }>(page, "GET", robotUrl);
  expect(enrolled.json.certificateState).toBe("valid");
  const days = (new Date(enrolled.json.notAfter).getTime() - Date.now()) / 86_400_000;
  expect(days).toBeGreaterThan(364);
  expect(days).toBeLessThanOrEqual(365);

  // The console hostname does not serve enrollment.
  const onConsole = await api(page, "POST", "/v1/robot-enrollment", {
    token: first.json.token,
    csr: "x",
  });
  expect(onConsole.status).toBe(404);

  // The console shows the certificate, then its revocation.
  const expected = enrolled.json.notAfter.slice(0, 10);
  const row = async () => {
    await page.goto("/robots");
    await page.getByRole("combobox", { name: "Site" }).click();
    await page.getByRole("option", { name: `Robots ${tag}` }).click();
    return page.getByRole("row").filter({ hasText: `Q-${tag}` });
  };
  const valid = await row();
  await expect(valid).toContainText("Valid");
  await expect(valid).toContainText(`until ${expected}`);

  const revoked = await api<{ certificateState: string }>(page, "POST", `${robotUrl}/revoke`);
  expect(revoked.json.certificateState).toBe("revoked");
  await expect(await row()).toContainText("Revoked");
});
