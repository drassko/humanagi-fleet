import { createLogger } from "@humanagi/shared";

/** Placeholder entry point; the robot-link service is built in its own backlog item. */
export const SERVICE_NAME = "robot-link";

export function main(): void {
  createLogger(SERVICE_NAME).info("robot-link skeleton started");
}
