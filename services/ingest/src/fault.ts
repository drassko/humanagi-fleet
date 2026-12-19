/**
 * Crash points for the stack tests (F-12 plan P4, Goal 1): active only when
 * INGEST_TEST_HOOKS=1, which only docker-compose.dev.yml sets, so an install
 * never has them. At each point the service reads INGEST_FAULT_FILE and exits
 * if the file names that point; Compose restarts it (`restart: unless-stopped`).
 */
import { readFileSync } from "node:fs";

export const FAULT_POINTS = [
  "exit-after-staging",
  "exit-after-readback",
  "exit-after-commit",
] as const;
export type FaultPoint = (typeof FAULT_POINTS)[number];

/** The exit code of a fault exit, so the tests can tell it from a crash. */
export const FAULT_EXIT_CODE = 86;

/** A no-op unless the hooks are on; otherwise exits at the point the fault file names. */
export function faultHook(
  file: string | undefined,
  exit: (code: number) => void = (code) => process.exit(code),
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): (point: FaultPoint) => void {
  if (file === undefined) return () => undefined;
  return (point) => {
    let named: string;
    try {
      named = read(file).trim();
    } catch {
      return; // no fault file: no fault
    }
    if (named === point) exit(FAULT_EXIT_CODE);
  };
}
