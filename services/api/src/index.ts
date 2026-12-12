import { createLogger } from "@humanagi/shared";

/** Placeholder entry point; the api service is built in its own backlog item. */
export const SERVICE_NAME = "api";

export function main(): void {
  createLogger(SERVICE_NAME).info("api skeleton started");
}
