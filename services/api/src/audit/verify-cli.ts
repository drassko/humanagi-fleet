/**
 * The audit verifier's command line (F-05, Technical Plan §8). Runs inside the
 * api container: `node --import tsx src/audit/verify-cli.ts [--anchors <file>]…
 * [--from-anchor <file>]`. Exit code 0 (ok), 1 (broken) or 2 (could not run).
 */
import { createLogger } from "@humanagi/shared";
import { loadConfig } from "../config.js";
import { createDb } from "../db/index.js";
import { runVerifier } from "./verify.js";

export function parseArgs(argv: string[]): { anchors: string[]; fromAnchor?: string } | string {
  const args = argv[0] === "--" ? argv.slice(1) : argv; // pnpm passes a leading "--" through
  const anchors: string[] = [];
  let fromAnchor: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    if ((flag === "--anchors" || flag === "--from-anchor") && value !== undefined) {
      if (flag === "--anchors") anchors.push(value);
      else fromAnchor = value;
      i += 1;
    } else {
      return `Unknown or incomplete argument: ${flag ?? ""}. Usage: verify-cli [--anchors <file>]… [--from-anchor <file>]`;
    }
  }
  return fromAnchor === undefined ? { anchors } : { anchors, fromAnchor };
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if (typeof parsed === "string") {
    console.error(parsed);
    return 2;
  }
  const logger = createLogger("audit-verify");
  const config = loadConfig(process.env);
  const db = createDb(config.db, { max: 2 });
  try {
    return await runVerifier({ db, logger, ...parsed });
  } finally {
    await db.close();
  }
}

if (process.argv[1]?.endsWith("verify-cli.ts")) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    },
  );
}
