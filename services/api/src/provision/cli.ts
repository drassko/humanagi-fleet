/**
 * The bootstrap commands (F-04, Technical Plan §8), run in the one-shot
 * `provision` container:
 *
 *   platform:create-super-admin --email <e> --first-name <f> --last-name <l> [--json]
 *   tenant:create --name <n> --alias <a> --admin-email <e> --admin-first-name <f> --admin-last-name <l> [--json]
 *   person:reset-credentials --email <e> [--json]
 *
 * Each prints the sign-in link and the one-time code once, on standard output
 * (or as one JSON object with --json, for tests), never to the structured log.
 * Exit codes: 0 done; 1 refused (the message says what to do); 2 could not run.
 */
import { createLogger } from "@humanagi/shared";
import { loadProvisionConfig } from "../config.js";
import { createPlatformDb } from "../db/platform.js";
import { clientCredentialsToken, KeycloakAdmin, KeycloakError } from "../keycloak/admin-client.js";
import { PROVISIONER_CLIENT, REALM } from "../keycloak/realm/spec.js";
import { createProvisioning, ProvisionRefused, type Command, type Issued } from "./service.js";

export const COMMANDS: readonly Command[] = [
  "platform:create-super-admin",
  "tenant:create",
  "person:reset-credentials",
];

const FLAGS: Record<Command, readonly string[]> = {
  "platform:create-super-admin": ["email", "first-name", "last-name"],
  "tenant:create": ["name", "alias", "admin-email", "admin-first-name", "admin-last-name"],
  "person:reset-credentials": ["email"],
};

export interface ParsedArgs {
  command: Command;
  values: Record<string, string>;
  json: boolean;
}

/** Parses `<command> --flag value … [--json]`; returns a usage message on error. */
export function parseArgs(argv: readonly string[]): ParsedArgs | string {
  const args = argv.filter((a) => a !== "--");
  const command = args[0] as Command | undefined;
  if (command === undefined || !COMMANDS.includes(command)) {
    return `Usage: provision <${COMMANDS.join(" | ")}> --flag value …`;
  }
  const wanted = FLAGS[command];
  const values: Record<string, string> = {};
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
    values[name] = value;
    i += 1;
  }
  const missing = wanted.filter((w) => values[w] === undefined);
  if (missing.length > 0) return `${command} needs ${missing.map((m) => `--${m}`).join(" ")}`;
  return { command, values, json };
}

function print(issued: Issued, json: boolean): void {
  if (json) {
    console.log(
      JSON.stringify({
        email: issued.email,
        personId: issued.personId,
        tenantId: issued.tenantId ?? null,
        link: issued.link,
        code: issued.code,
        codeExpiresAt: issued.codeExpiresAt.toISOString(),
      }),
    );
    return;
  }
  console.log(`Sign-in link for ${issued.email} (it carries no secret):`);
  console.log(`  ${issued.link}`);
  console.log("One-time code (shown once; send it separately from the link):");
  console.log(`  ${issued.code}`);
  console.log(`The code works until ${issued.codeExpiresAt.toISOString()} (UTC).`);
}

function explain(err: unknown): string {
  if (err instanceof KeycloakError) {
    if (err.status === 0)
      return "Keycloak cannot be reached. Is the stack running? Run `pnpm dev`.";
    if (err.status === 401 || err.status === 400) {
      return "The provisioning account cannot sign in to Keycloak. Has the realm been applied? Run `pnpm dev`.";
    }
  }
  return (err as Error).message;
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (typeof parsed === "string") {
    console.error(parsed);
    return 2;
  }
  const cfg = loadProvisionConfig(process.env);
  const platformDb = createPlatformDb(cfg.db);
  const keycloak = new KeycloakAdmin(
    cfg.keycloakUrl,
    clientCredentialsToken(cfg.keycloakUrl, REALM, PROVISIONER_CLIENT, cfg.provisionerSecret),
  );
  const service = createProvisioning({
    platformDb,
    keycloak,
    publicOrigin: cfg.publicOrigin,
    codeTtlS: cfg.codeTtlS,
    logger: createLogger("provision"),
  });
  const v = parsed.values;
  try {
    const issued =
      parsed.command === "platform:create-super-admin"
        ? await service.createSuperAdmin({
            email: v["email"] ?? "",
            firstName: v["first-name"] ?? "",
            lastName: v["last-name"] ?? "",
          })
        : parsed.command === "tenant:create"
          ? await service.createTenant(v["name"] ?? "", v["alias"] ?? "", {
              email: v["admin-email"] ?? "",
              firstName: v["admin-first-name"] ?? "",
              lastName: v["admin-last-name"] ?? "",
            })
          : await service.resetCredentials(v["email"] ?? "");
    print(issued, parsed.json);
    return 0;
  } catch (err) {
    console.error(`${parsed.command}: ${explain(err)}`);
    return err instanceof ProvisionRefused ? 1 : 2;
  } finally {
    await platformDb.close();
  }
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
