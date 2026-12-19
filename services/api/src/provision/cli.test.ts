// Synthetic test data: not real people or organizations (CLAUDE.md §5.2).
/**
 * The bootstrap commands' output and messages (F-39, plan item 18): `print`
 * in both forms, with and without a code, and the refusal hints.
 */
import { describe, expect, it } from "vitest";
import { explain, parseArgs, print } from "./cli.js";
import { ProvisionRefused } from "./refused.js";
import type { Issued, TenantIssued } from "./service.js";

const invitedUntil = new Date("2026-12-23T10:00:00.000Z");
const tenantIssued = (code: string | null): TenantIssued => ({
  email: "ana@acme.example",
  personId: "00000000-0000-4000-8000-0000000000b1",
  tenantId: "00000000-0000-4000-8000-0000000000a1",
  link: "https://console.example.test/v1/auth/login?intent=tenant&org=acme",
  code,
  invitedUntil,
});

function printed(issued: Issued | TenantIssued, json: boolean): string[] {
  const lines: string[] = [];
  print(issued, json, (line) => lines.push(line));
  return lines;
}

describe("print", () => {
  it("prints a tenant admin's link, code and invitation expiry", () => {
    const out = printed(tenantIssued("FAKECODEABCDEFGHJKLM"), false).join("\n");
    expect(out).toContain("https://console.example.test/v1/auth/login?intent=tenant&org=acme");
    expect(out).toContain("  FAKECODEABCDEFGHJKLM");
    expect(out).toContain("Invited until 2026-12-23T10:00:00.000Z (UTC).");
  });

  it("says an existing account signs in with its own password when there is no code", () => {
    const out = printed(tenantIssued(null), false).join("\n");
    expect(out).toContain("signs in with their own password");
    expect(out).not.toContain("One-time code");
  });

  it("prints one JSON object, with code null when there is none", () => {
    for (const code of ["FAKECODEABCDEFGHJKLM", null]) {
      const lines = printed(tenantIssued(code), true);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] ?? "")).toEqual({
        email: "ana@acme.example",
        personId: "00000000-0000-4000-8000-0000000000b1",
        tenantId: "00000000-0000-4000-8000-0000000000a1",
        link: "https://console.example.test/v1/auth/login?intent=tenant&org=acme",
        code,
        invitedUntil: "2026-12-23T10:00:00.000Z",
      });
    }
  });

  it("keeps the super admin's form, with the code's own expiry", () => {
    const issued: Issued = {
      email: "root@platform.example",
      personId: "00000000-0000-4000-8000-0000000000d1",
      link: "https://console.example.test/v1/auth/login?intent=platform",
      code: "FAKECODEABCDEFGHJKLM",
      codeExpiresAt: invitedUntil,
    };
    expect(JSON.parse(printed(issued, true)[0] ?? "")).toMatchObject({
      codeExpiresAt: "2026-12-23T10:00:00.000Z",
    });
  });
});

describe("explain", () => {
  it("points an active tenant's create at the console's re-invite", () => {
    expect(explain(new ProvisionRefused("tenant-exists"))).toBe(
      "This tenant is already active. If no one has signed in yet, re-invite the first admin from the console's Tenants page.",
    );
  });

  it("adds the flag hint the service leaves out", () => {
    expect(explain(new ProvisionRefused("domains-required"))).toContain("--email-domains");
    expect(explain(new ProvisionRefused("person-not-found"))).toBe(
      "No person has that email address",
    );
  });
});

describe("parseArgs", () => {
  it("reads tenant:create with --json", () => {
    expect(
      parseArgs([
        "tenant:create",
        "--name",
        "Acme Plant",
        "--alias",
        "acme",
        "--admin-email",
        "ana@acme.example",
        "--admin-first-name",
        "Ana",
        "--admin-last-name",
        "Admin",
        "--email-domains",
        "acme.example",
        "--json",
      ]),
    ).toMatchObject({ command: "tenant:create", json: true });
  });
});

describe("parseArgs: sensor commands (F-11)", () => {
  it("collects a repeated --member", () => {
    expect(
      parseArgs([
        "sensor:register-kit",
        "--type",
        "humanagi.a2w-inspection-kit",
        "--label",
        "Kit 1",
        "--member",
        "thermal=a",
        "--member",
        "visual=b",
      ]),
    ).toEqual({
      command: "sensor:register-kit",
      values: {
        type: "humanagi.a2w-inspection-kit",
        label: "Kit 1",
        member: ["thermal=a", "visual=b"],
      },
      json: false,
    });
  });

  it("takes --file - and refuses any other value", () => {
    expect(parseArgs(["catalogue:import", "--file", "-"])).toMatchObject({ values: { file: "-" } });
    expect(parseArgs(["catalogue:import", "--file", "x.yaml"])).toBe(
      "--file takes - (standard input)",
    );
    expect(parseArgs(["catalogue:import"])).toMatchObject({ values: {} });
  });

  it("needs exactly one of a one-of group", () => {
    expect(parseArgs(["sensor:register-unit", "--type", "t.x"])).toBe(
      "sensor:register-unit needs exactly one of --serial --asset-tag",
    );
    expect(
      parseArgs(["sensor:register-unit", "--type", "t.x", "--serial", "1", "--asset-tag", "2"]),
    ).toBe("sensor:register-unit needs exactly one of --serial --asset-tag");
    expect(parseArgs(["sensor:retire"])).toBe(
      "sensor:retire needs exactly one of --sensor-unit --kit",
    );
    expect(parseArgs(["sensor:retire", "--kit", "K"])).toMatchObject({ values: { kit: "K" } });
  });

  it("refuses an unknown flag and a repeated single flag", () => {
    expect(parseArgs(["sensor:list", "--kit", "K"])).toMatch(
      /^Unknown or incomplete argument: --kit/,
    );
    expect(parseArgs(["sensor:withdraw", "--kit", "A", "--kit", "B"])).toBe("--kit is given twice");
  });
});
