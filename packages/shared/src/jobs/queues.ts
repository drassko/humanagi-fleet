/**
 * The closed list of job queue names (F-20a, ADR-0050). A job's queue picks
 * the worker handler that runs it. The worker's Python registry is checked
 * against `queues.json`, which is generated from this list (`pnpm --filter
 * @humanagi/shared gen:queues`; `queues.test.ts` fails when it is stale).
 * Test queues are registered by the worker only when WORKER_TEST_HOOKS=1.
 */
// map.import and map.grid: F-13 (design §7). map.publish and map.backfill_keys:
// F-15a (plan item 25b). routes.tables and plan.route: F-16 (plan items 16, 22).
export const QUEUE_NAMES = [
  "map.backfill_keys",
  "map.grid",
  "map.import",
  "map.publish",
  "plan.route",
  "routes.tables",
  "test.echo",
  "test.fail",
  "test.slow",
  "test.spin",
] as const;

export type QueueName = (typeof QUEUE_NAMES)[number];

/** Queue names have two or more lower-case parts separated by dots (`app.job_enqueue` checks the same). */
export const QUEUE_NAME_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export function isQueueName(value: unknown): value is QueueName {
  return typeof value === "string" && (QUEUE_NAMES as readonly string[]).includes(value);
}
