// The Compose health check of robot-link (F-08 §11): healthy while the
// readiness file is recent and the certificate cache can admit robots.
import { readFileSync } from "node:fs";

const path = process.env.READY_FILE || "/tmp/ready";
try {
  const ready = JSON.parse(readFileSync(path, "utf8"));
  const recent = Date.now() - Number(ready.at) < 20_000;
  const serving = ready.state === "fresh" || ready.state === "stale";
  process.exit(recent && serving ? 0 : 1);
} catch {
  process.exit(1);
}
