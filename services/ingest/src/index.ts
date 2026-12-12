import { createLogger } from "@humanagi/shared";

/** Placeholder entry point; the ingest service is built in its own backlog item. */
export const SERVICE_NAME = "ingest";

export function main(): void {
  createLogger(SERVICE_NAME).info("ingest skeleton started");
}
