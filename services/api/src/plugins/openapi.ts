/**
 * OpenAPI 3.1 built from the route schemas (CLAUDE.md §5.3). The document is
 * served only in development; the CI diff check starts in F-04.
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
      },
    });
    if (serveDocument) {
      app.get("/v1/openapi.json", { schema: { hide: true }, config: { audit: "none" } }, () =>
        app.swagger(),
      );
    }
  },
  { name: "humanagi-openapi" },
);
