/**
 * The closed list of audit actions (F-05, Technical Plan §5). Every audited
 * change names one of these; each has its target kind, the stages it may be
 * written with, and the shape of its `details` (IDs and fixed values only,
 * Technical Plan §3). Later items add their actions here.
 */
import { Type, type TObject } from "typebox";

export const STAGES = ["done", "requested", "succeeded", "failed"] as const;
export type Stage = (typeof STAGES)[number];

export interface ActionSpec {
  targetKind: string;
  stages: readonly Stage[];
  details: TObject;
}

const Digits = Type.String({ pattern: "^[0-9]+$" });

export const AUDIT_ACTIONS = {
  // Row 1 of every chain. A tenant chain records the platform row that opened it.
  "audit.chain.opened": {
    targetKind: "tenant",
    stages: ["done"],
    details: Type.Object({ opened_seq: Type.Optional(Digits) }, { additionalProperties: false }),
  },
  // The platform row written when a tenant chain is opened.
  "audit.tenant_chain.opened": {
    targetKind: "tenant",
    stages: ["done"],
    details: Type.Object({}, { additionalProperties: false }),
  },
} as const satisfies Record<string, ActionSpec>;

export type AuditAction = keyof typeof AUDIT_ACTIONS;

// Test-only additions (withTestActions), looked up beside the closed list.
const testActions = new Map<string, ActionSpec>();

export function actionSpec(name: string): ActionSpec | undefined {
  return (AUDIT_ACTIONS as Record<string, ActionSpec>)[name] ?? testActions.get(name);
}

export function isAuditAction(name: string): boolean {
  return actionSpec(name) !== undefined;
}

/**
 * Adds actions for the duration of `fn` (tests only). Refused outside
 * NODE_ENV=test, so production code can never widen the closed list.
 */
export async function withTestActions<T>(
  extra: Record<string, ActionSpec>,
  fn: () => Promise<T>,
): Promise<T> {
  if (process.env["NODE_ENV"] !== "test") {
    throw new Error("withTestActions is for tests only (NODE_ENV=test)");
  }
  const added = Object.keys(extra).filter((name) => !isAuditAction(name));
  for (const name of added) testActions.set(name, extra[name] as ActionSpec);
  try {
    return await fn();
  } finally {
    for (const name of added) testActions.delete(name);
  }
}
