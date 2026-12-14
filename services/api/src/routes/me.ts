/**
 * `GET /v1/me` (F-04, Technical Plan §9): who is signed in, with which
 * authority. A platform session answers the platform role and no tenant; a
 * tenant session answers the tenant (name read on this request, alias from the
 * session) and the person's grants. Never both.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { MeResponseSchema } from "@humanagi/shared/access-schema";
import type { MeResponse } from "@humanagi/shared/access";
import type { FastifyInstance } from "fastify";
import { ProblemError } from "../plugins/problem.js";
import type { Db, SessionPerson } from "../db/index.js";

export interface MeDeps {
  db: Pick<Db, "sessionPerson">;
}

export function meRoutes({ db }: MeDeps) {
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
        if (p.authority === "platform") {
          return { person, platform: { roles: ["super_admin"] }, tenant: null };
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
        };
      },
    );
  };
}
