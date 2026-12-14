// Container health check for console-dev (F-02): a TLS 1.3 request to Vite
// inside the container, verifying its certificate as "console-dev" against the
// dev CA (the image has no curl).
import { readFileSync } from "node:fs";
import https from "node:https";

const request = https.get(
  "https://localhost:5443/",
  {
    servername: "console-dev",
    ca: readFileSync("/etc/humanagi/tls/ca.pem"),
    minVersion: "TLSv1.3",
    timeout: 3000,
  },
  (response) => {
    response.resume();
    process.exit(response.statusCode === 200 ? 0 : 1);
  },
);
request.on("timeout", () => request.destroy(new Error("timeout")));
request.on("error", () => process.exit(1));
