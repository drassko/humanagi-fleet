// Container health check for api (F-03): readiness over TLS 1.3 inside the
// container. The CA is trusted through NODE_EXTRA_CA_CERTS; the certificate is
// issued for "api", so that is the name verified.
import https from "node:https";

const request = https.get(
  "https://localhost:8443/v1/ready",
  { servername: "api", minVersion: "TLSv1.3", timeout: 3000 },
  (response) => {
    response.resume();
    process.exit(response.statusCode === 200 ? 0 : 1);
  },
);
request.on("timeout", () => request.destroy(new Error("timeout")));
request.on("error", () => process.exit(1));
