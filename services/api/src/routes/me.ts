/**
 * `GET /v1/me` and `PUT /v1/me/settings` (F-04, Technical Plan §9): who is
 * signed in, with which authority, and their display settings. A platform session answers the platform role and no tenant; a
 * tenant session answers the tenant (name read on this request, alias from the
 * session) and the person's grants. Never both. Settings belong to the
 * session's person, found through the session, never by a person ID.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { MeResponseSchema, SettingsSchema } from "@humanagi/shared/access-schema";
import type { MeResponse } from "@humanagi/shared/access";
import type { FastifyInstance } from "fastify";
import { ProblemError } from "../plugins/problem.js";
import type { Db, SessionPerson } from "../db/index.js";

export interface MeDeps {
  db: Pick<Db, "sessionPerson" | "settingsGet" | "settingsPut">;
  now: () => Date;
}

export function meRoutes({ db, now }: MeDeps) {
  return (app: FastifyInstance) => {
    app.withTypeProvider<TypeBoxTypeProvider>().get(
      "/v1/me",
      {
        config: { auth: { authority: "any" }, audit: "none" },
        schema: {
          summary: "The signed-in person, their authority and their grants",
          security: [{ consoleSession: [] }],
          response: { 200: MeResponseSchema },
        },
      },
      async (request): Promise<MeResponse> => {
        const p = request.principal!;
        // The session was read a moment ago; a row gone now means it just ended.
        const found = await db.sessionPerson(p.idHash);
        if (found === null) throw new ProblemError("unauthenticated");
        const person: SessionPerson = found;
        const settings = await db.settingsGet(p.idHash);
        if (p.authority === "platform") {
          return { person, platform: { roles: ["super_admin"] }, tenant: null, settings };
        }
        const grants = await request.tenantTx((_q, g) => Promise.resolve(g));
        return {
          person,
          platform: { roles: [] },
          tenant: {
            id: p.tenantId!,
            name: p.tenantName!,
            alias: p.orgAlias!,
            grants: [...grants],
          },
          settings,
        };
      },
    );

    // A display preference, not a configuration change: not audited (rule 16;
    // NO_AUDIT_ROUTES gives the reason).
    app.withTypeProvider<TypeBoxTypeProvider>().put(
      "/v1/me/settings",
      {
        config: { auth: { authority: "any" }, audit: "none" },
        schema: {
          summary: "Save the signed-in person's display settings",
          security: [{ consoleSession: [] }],
          body: SettingsSchema,
          response: { 204: { description: "Saved", type: "null" } },
        },
      },
      async (request, reply) => {
        await db.settingsPut(request.principal!.idHash, request.body, now());
        return reply.code(204).send(null);
      },
    );
  };
}
