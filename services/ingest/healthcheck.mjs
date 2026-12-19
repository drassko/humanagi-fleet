// The Compose health check of ingest (F-12 §14): healthy while the readiness
// file is recent and says ready — a fresh certificate list and a reachable
// bucket. Unlike robot-link's, a stale list is unhealthy: ingest fails closed.
import { readFileSync } from "node:fs";

const path = process.env.READY_FILE || "/tmp/ready";
try {
  const ready = JSON.parse(readFileSync(path, "utf8"));
  const recent = Date.now() - Number(ready.at) < 20_000;
  process.exit(recent && ready.ready === true ? 0 : 1);
} catch {
  process.exit(1);
}
