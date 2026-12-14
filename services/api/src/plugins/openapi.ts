/**
 * OpenAPI 3.1 built from the route schemas (CLAUDE.md §5.3). The document is
 * served only in development; a committed snapshot and CI's breaking-change
 * check guard it (F-04, plan item 28).
 */
import swagger from "@fastify/swagger";
import fp from "fastify-plugin";

export const openapiPlugin = fp<{ serveDocument: boolean }>(
  async (app, { serveDocument }) => {
    await app.register(swagger, {
      openapi: {
        openapi: "3.1.0",
        info: { title: "HumanAGI Fleet API", version: "1" },
        // Routes register their full /v1/... paths, so the server URL is the root.
        servers: [{ url: "/" }],
        // A busy or unreachable database answers 503 with Retry-After (F-05,
        // Technical Plan §9); routes that write reference this response.
        components: {
          // The console's session (F-04, Technical Plan §1). F-21 and F-24 add bearer schemes.
          securitySchemes: {
            consoleSession: { type: "apiKey", in: "cookie", name: "__Host-hf_session" },
          },
          headers: {
            RetryAfter: {
              description: "Seconds to wait before retrying the request.",
              schema: { type: "integer", minimum: 1 },
            },
          },
          responses: {
            ServiceUnavailable: {
              description: "The database was busy or unreachable; the request may be retried.",
              headers: { "Retry-After": { $ref: "#/components/headers/RetryAfter" } },
              content: {
                "application/problem+json": {
                  schema: {
                    type: "object",
                    required: ["type", "title", "status", "request_id"],
                    properties: {
                      type: { type: "string" },
                      title: { type: "string" },
                      status: { type: "integer" },
                      detail: { type: "string" },
                      request_id: { type: "string" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (serveDocument) {
      app.get(
        "/v1/openapi.json",
        { schema: { hide: true }, config: { auth: "public", audit: "none" } },
        () => app.swagger(),
      );
    }
  },
  { name: "humanagi-openapi" },
);
