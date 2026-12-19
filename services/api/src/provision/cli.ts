/**
 * The bootstrap commands (F-04, Technical Plan §8), run in the one-shot
 * `provision` container:
 *
 *   platform:create-super-admin --email <e> --first-name <f> --last-name <l> [--json]
 *   tenant:create --name <n> --alias <a> --admin-email <e> --admin-first-name <f> --admin-last-name <l> --email-domains <d,…> [--json]
 *   person:reset-credentials --email <e> [--json]
 *   tenant:set-email-domains --alias <a> --email-domains <d,…> [--json]   (F-31)
 *
 * Each prints the sign-in link and the one-time code once, on standard output
 * (or as one JSON object with --json, for tests), never to the structured log.
 * `tenant:create` invites the first admin (F-39): a code only for a new or
 * unused account, and an invitation that lasts 7 days.
 * Exit codes: 0 done; 1 refused (the message says what to do); 2 could not run.
 */
import { randomUUID } from "node:crypto";
import { createLogger } from "@humanagi/shared";
import { LAUNCH_DESCRIPTORS_DIR } from "@humanagi/sensor-schema/node";
import { loadPlatformDbConfig, loadProvisionConfig } from "../config.js";
import { createPlatformDb, type PlatformContext } from "../db/platform.js";
import { clientCredentialsToken, KeycloakAdmin, KeycloakError } from "../keycloak/admin-client.js";
import { PROVISIONER_CLIENT, REALM } from "../keycloak/realm/spec.js";
import { parseDomainList } from "../users/domains.js";
import {
  createProvisioning,
  ProvisionRefused,
  type CliCommand,
  type Issued,
  type RefusalCode,
  type TenantIssued,
} from "./service.js";
import { runSensorCommand, SENSOR_COMMANDS, type SensorCommand } from "./sensors.js";

export const COMMANDS: readonly (CliCommand | SensorCommand)[] = [
  "platform:create-super-admin",
  "tenant:create",
  "person:reset-credentials",
  "tenant:set-email-domains",
  ...SENSOR_COMMANDS,
];

/** A command's flags (F-11): required, optional, repeatable, and groups of which exactly one is given. */
interface FlagSpec {
  required: readonly string[];
  optional?: readonly string[];
  repeatable?: readonly string[];
  oneOf?: readonly (readonly string[])[];
}

const FLAGS: Record<CliCommand | SensorCommand, FlagSpec> = {
  "platform:create-super-admin": { required: ["email", "first-name", "last-name"] },
  "tenant:create": {
    required: [
      "name",
      "alias",
      "admin-email",
      "admin-first-name",
      "admin-last-name",
      "email-domains",
    ],
  },
  "person:reset-credentials": { required: ["email"] },
  "tenant:set-email-domains": { required: ["alias", "email-domains"] },
  "catalogue:import": { required: [], optional: ["file", "performed-by"] },
  "sensor:register-unit": {
    required: ["type"],
    optional: ["calibration", "performed-by"],
    oneOf: [["serial", "asset-tag"]],
  },
  "sensor:register-kit": {
    required: ["type", "label"],
    optional: ["performed-by"],
    repeatable: ["member"],
  },
  "sensor:assign": { required: ["kit", "tenant"], optional: ["performed-by"] },
  "sensor:withdraw": { required: ["kit"], optional: ["performed-by"] },
  "sensor:retire": { required: [], optional: ["performed-by"], oneOf: [["sensor-unit", "kit"]] },
  "sensor:list": { required: [] },
};

/** Flags whose only value is `-`, standard input. */
const STDIN_FLAGS = new Set(["file", "calibration"]);

/** Printed with every command that sets email domains (F-31 decision 19). */
export const DOMAIN_REMINDER =
  "List only email domains the customer owns: anyone with an address there can be invited as a new account.";

export interface ParsedArgs {
  command: CliCommand | SensorCommand;
  values: Record<string, string | string[]>;
  json: boolean;
}

/** Parses `<command> --flag value … [--json]`; returns a usage message on error. */
export function parseArgs(argv: readonly string[]): ParsedArgs | string {
  const args = argv.filter((a) => a !== "--");
  const command = args[0] as CliCommand | SensorCommand | undefined;
  if (command === undefined || !COMMANDS.includes(command)) {
    return `Usage: provision <${COMMANDS.join(" | ")}> --flag value …`;
  }
  const spec = FLAGS[command];
  const repeatable = spec.repeatable ?? [];
  const wanted = [
    ...spec.required,
    ...(spec.optional ?? []),
    ...repeatable,
    ...(spec.oneOf ?? []).flat(),
  ];
  const values: Record<string, string | string[]> = {};
  let json = false;
  for (let i = 1; i < args.length; i += 1) {
    const flag = args[i] ?? "";
    if (flag === "--json") {
      json = true;
      continue;
    }
    const name = flag.startsWith("--") ? flag.slice(2) : "";
    const value = args[i + 1];
    if (!wanted.includes(name) || value === undefined || value.startsWith("--")) {
      return `Unknown or incomplete argument: ${flag}. ${command} takes ${wanted.map((w) => `--${w}`).join(" ")}`;
    }
    if (STDIN_FLAGS.has(name) && value !== "-") {
      return `--${name} takes - (standard input)`;
    }
    if (repeatable.includes(name)) {
      const list = values[name];
      values[name] = Array.isArray(list) ? [...list, value] : [value];
    } else if (values[name] !== undefined) {
      return `--${name} is given twice`;
    } else {
      values[name] = value;
    }
    i += 1;
  }
  const missing = spec.required.filter((w) => values[w] === undefined);
  if (missing.length > 0) return `${command} needs ${missing.map((m) => `--${m}`).join(" ")}`;
  for (const group of spec.oneOf ?? []) {
    if (group.filter((g) => values[g] !== undefined).length !== 1) {
      return `${command} needs exactly one of ${group.map((g) => `--${g}`).join(" ")}`;
    }
  }
  return { command, values, json };
}

/** Prints a super admin's or reset code (`Issued`), or a tenant admin's invitation (`TenantIssued`). */
export function print(
  issued: Issued | TenantIssued,
  json: boolean,
  out: (line: string) => void = console.log,
): void {
  if ("invitedUntil" in issued) {
    if (json) {
      out(
        JSON.stringify({
          email: issued.email,
          personId: issued.personId,
          tenantId: issued.tenantId,
          link: issued.link,
          code: issued.code,
          invitedUntil: issued.invitedUntil.toISOString(),
        }),
      );
      return;
    }
    out(`Sign-in link for ${issued.email} (it carries no secret):`);
    out(`  ${issued.link}`);
    if (issued.code === null) {
      out("No code: this person already has an account and signs in with their own password.");
    } else {
      out("One-time code (shown once; send it separately from the link):");
      out(`  ${issued.code}`);
    }
    out(`Invited until ${issued.invitedUntil.toISOString()} (UTC).`);
    return;
  }
  if (json) {
    out(
      JSON.stringify({
        email: issued.email,
        personId: issued.personId,
        link: issued.link,
        code: issued.code,
        codeExpiresAt: issued.codeExpiresAt.toISOString(),
      }),
    );
    return;
  }
  out(`Sign-in link for ${issued.email} (it carries no secret):`);
  out(`  ${issued.link}`);
  out("One-time code (shown once; send it separately from the link):");
  out(`  ${issued.code}`);
  out(`The code works until ${issued.codeExpiresAt.toISOString()} (UTC).`);
}

/** Refusal messages with the command-line hints the service leaves out. */
const HINTS: Partial<Record<RefusalCode, string>> = {
  "tenant-exists":
    "This tenant is already active. If no one has signed in yet, re-invite the first admin from the console's Tenants page.",
  "alias-taken": "The alias already belongs to another tenant. Choose another --alias.",
  "alias-invalid": "The --alias must be lower-case letters, digits and hyphens.",
  "domains-required": "At least one email domain is required (--email-domains).",
  "domains-differ":
    "The tenant is being set up with other email domains. Repeat the command with the same --email-domains.",
  "domain-taken": "An email domain already belongs to another tenant. Check --email-domains.",
  "email-domain-not-allowed":
    "The first admin's email is outside --email-domains and has no account.",
  "tenant-not-found": "No tenant has that --alias.",
};

/** F-11 (Technical Plan §5.2): the sensor commands' hints, where they differ or add one. */
const SENSOR_HINTS: Partial<Record<RefusalCode, string>> = {
  "tenant-not-found": "No tenant has that --tenant ID.",
  "descriptor-conflict":
    "That version is stored with other content. Give the file a new minor or major version.",
  "descriptor-id-not-local":
    "Operator descriptor IDs start with local. (IDs without it belong to releases).",
  "unknown-type": "Sensor type not in the catalogue. Run sensor:list.",
  "label-taken": "Kit label already used. Choose another --label.",
  "unit-not-found": "Sensor unit or kit not found. Run sensor:list.",
  "unit-in-kit": "Sensor unit already in a kit. Retire that kit first.",
  "unit-held": "Kit held by a tenant. Withdraw it first.",
};

export function explain(err: unknown, command?: string): string {
  if (err instanceof ProvisionRefused) {
    const sensor =
      command !== undefined && (SENSOR_COMMANDS as readonly string[]).includes(command);
    const head = (sensor ? SENSOR_HINTS[err.code] : undefined) ?? HINTS[err.code] ?? err.message;
    return [head, ...err.details.map((d) => `  ${d}`)].join("\n");
  }
  if (err instanceof KeycloakError) {
    if (err.status === 0)
      return "Keycloak cannot be reached. Is the stack running? Run `pnpm dev`.";
    if (err.status === 401 || err.status === 400) {
      return "The provisioning account cannot sign in to Keycloak. Has the realm been applied? Run `pnpm dev`.";
    }
  }
  return (err as Error).message;
}

export async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (typeof parsed === "string") {
    console.error(parsed);
    return 2;
  }
  if ((SENSOR_COMMANDS as readonly string[]).includes(parsed.command)) {
    return runSensorCli(parsed.command as SensorCommand, parsed.values, parsed.json);
  }
  const cfg = loadProvisionConfig(process.env);
  // One lock connection: tenant:create takes the alias lock (F-39).
  const logger = createLogger("provision");
  const platformDb = createPlatformDb(cfg.db, {
    lockMax: 1,
    onAfterCommitError: (err) => logger.error({ err }, "after-commit work failed"),
  });
  const keycloak = new KeycloakAdmin(
    cfg.keycloakUrl,
    clientCredentialsToken(cfg.keycloakUrl, REALM, PROVISIONER_CLIENT, cfg.provisionerSecret),
  );
  const service = createProvisioning({
    platformDb,
    keycloak,
    publicOrigin: cfg.publicOrigin,
    codeTtlS: cfg.codeTtlS,
    logger,
  });
  const v = parsed.values as Record<string, string>;
  const ctx: PlatformContext = {
    requestId: `cli:${parsed.command}:${randomUUID()}`,
    actor: { kind: "system" },
  };
  let emailDomains: string[] = [];
  if (v["email-domains"] !== undefined) {
    const list = parseDomainList(v["email-domains"]);
    if ("invalid" in list) {
      console.error(`${parsed.command}: ${list.invalid} is not a valid domain name`);
      await platformDb.close();
      return 1;
    }
    emailDomains = list.domains;
    console.error(DOMAIN_REMINDER);
  }
  try {
    if (parsed.command === "tenant:set-email-domains") {
      const set = await service.setEmailDomains(ctx, v["alias"] ?? "", emailDomains);
      console.log(
        parsed.json
          ? JSON.stringify(set)
          : `Email domains of tenant ${set.tenantId}: ${set.emailDomains.join(", ")}`,
      );
      return 0;
    }
    const issued =
      parsed.command === "platform:create-super-admin"
        ? await service.createSuperAdmin(ctx, {
            email: v["email"] ?? "",
            firstName: v["first-name"] ?? "",
            lastName: v["last-name"] ?? "",
          })
        : parsed.command === "tenant:create"
          ? await service.createTenant(ctx, {
              name: v["name"] ?? "",
              alias: v["alias"] ?? "",
              emailDomains,
              admin: {
                email: v["admin-email"] ?? "",
                firstName: v["admin-first-name"] ?? "",
                lastName: v["admin-last-name"] ?? "",
              },
            })
          : await service.resetCredentials(ctx, v["email"] ?? "");
    print(issued, parsed.json);
    return 0;
  } catch (err) {
    console.error(`${parsed.command}: ${explain(err, parsed.command)}`);
    return err instanceof ProvisionRefused ? 1 : 2;
  } finally {
    await platformDb.close();
  }
}

/** Runs a sensor command (F-11): the platform login only, no Keycloak. */
async function runSensorCli(
  command: SensorCommand,
  values: Record<string, string | string[]>,
  json: boolean,
): Promise<number> {
  const platformDb = createPlatformDb(loadPlatformDbConfig(process.env), { max: 1 });
  const stdin = values["file"] === "-" || values["calibration"] === "-" ? await readStdin() : "";
  try {
    await runSensorCommand(command, values, {
      platformDb,
      stdin,
      out: (line) => console.log(line),
      requestId: `cli:${command}:${randomUUID()}`,
      descriptorsDir: LAUNCH_DESCRIPTORS_DIR,
      json,
    });
    return 0;
  } catch (err) {
    console.error(`${command}: ${explain(err, command)}`);
    return err instanceof ProvisionRefused ? 1 : 2;
  } finally {
    await platformDb.close();
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

// process.exit: the HTTP agent keeps idle connections open.
if (process.argv[1]?.endsWith("provision/cli.ts")) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    },
  );
}
