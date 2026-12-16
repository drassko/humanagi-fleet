/**
 * The `authenticate` step (F-04, Technical Plan §4) and the CSRF guard, as one
 * plugin. For every route that is not `"public"` it finds the session from the
 * cookie (the cookie adapter; F-21 and F-24 add a bearer adapter producing the
 * same principal), re-reads the tenant or the platform grant, checks the
 * authority, the tab's context and the second factor, and decorates
 * `request.principal` and `request.tenantTx(fn)`.
 */
import cookie from "@fastify/cookie";
import { canAtSite, canTenantWide, isTenantRole, type Grant } from "@humanagi/shared/access";
import type { FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import type { Lifetimes } from "../config.js";
import type { Db, Query, SessionRow, TxOptions } from "../db/index.js";
import {
  problem,
  ProblemError,
  PROBLEM_CONTENT_TYPE,
  sendProblem,
  type ProblemSlug,
} from "../plugins/problem.js";
import { csrfRefusal, isCsrfExempt, STATE_CHANGING } from "./csrf.js";
import type { AuthDeclaration } from "./declaration.js";
import { hashSessionId, mfaFresh, SESSION_COOKIE, sessionEnded, TOUCH_EVERY_S } from "./session.js";

export interface Principal {
  personId: string;
  authority: "platform" | "tenant";
  tenantId: string | null;
  /** From `app.tenant_summary`, read on this request (tenant sessions). */
  tenantName: string | null;
  orgAlias: string | null;
  stepUpAt: Date | null;
  /** The session's ID hash (settings are found by it, never by a person ID). */
  idHash: Buffer;
}

export type TenantTxFn<T> = (q: Query, grants: readonly Grant[]) => Promise<T>;

declare module "fastify" {
  interface FastifyContextConfig {
    auth?: AuthDeclaration;
  }
  interface FastifyRequest {
    principal: Principal | null;
    /** Runs `fn` in the tenant's transaction after the route's capability check. */
    tenantTx<T>(fn: TenantTxFn<T>, options?: TxOptions): Promise<T>;
    tenantTxUsed: boolean;
  }
}

export type AuthDb = Pick<
  Db,
  "tx" | "sessionGet" | "sessionTouch" | "sessionDelete" | "tenantSummary" | "platformGrantOf"
>;

export interface AuthenticateOptions {
  db: AuthDb;
  publicOrigin: string;
  lifetimes: Lifetimes;
  now: () => Date;
}

/**
 * The session part of the check (F-04 §4), shared with the live WebSocket's
 * upgrade and its re-check (F-09): the session exists, has not ended, and its
 * tenant is still active (or its platform grant still exists).
 * `ended` with `idHash` means the caller deletes the session.
 */
export type SessionCheck =
  | { kind: "ok"; row: SessionRow; tenantName: string | null }
  | { kind: "ended"; deleteIdHash?: Buffer };

export async function checkSession(
  db: Pick<AuthDb, "sessionGet" | "tenantSummary" | "platformGrantOf">,
  idHash: Buffer,
  at: Date,
  lifetimes: Lifetimes,
): Promise<SessionCheck> {
  const row = await db.sessionGet(idHash);
  if (row === null) return { kind: "ended" };
  if (sessionEnded(row, at, lifetimes)) return { kind: "ended", deleteIdHash: idHash };
  if (row.authority === "tenant") {
    const tenant = row.tenantId === null ? null : await db.tenantSummary(row.tenantId);
    if (tenant === null || tenant.status !== "active")
      return { kind: "ended", deleteIdHash: idHash };
    return { kind: "ok", row, tenantName: tenant.name };
  }
  if (!(await db.platformGrantOf(row.personId))) return { kind: "ended", deleteIdHash: idHash };
  return { kind: "ok", row, tenantName: null };
}

export const CONTEXT_HEADER = "x-hf-context";
export const BACKGROUND_HEADER = "x-hf-background";

export function sessionCookieOptions() {
  return { path: "/", httpOnly: true, secure: true, sameSite: "strict" as const };
}

export const authenticatePlugin = fp<AuthenticateOptions>(
  async (app, { db, publicOrigin, lifetimes, now }) => {
    await app.register(cookie);
    app.decorateRequest("principal", null);
    app.decorateRequest("tenantTxUsed", false);
    app.decorateRequest("tenantTx", async function tenantTx<
      T,
    >(this: FastifyRequest, fn: TenantTxFn<T>, options?: TxOptions): Promise<T> {
      const p = this.principal;
      if (p === null || p.authority !== "tenant" || p.tenantId === null) {
        throw new Error("tenantTx used on a request without a tenant session");
      }
      this.tenantTxUsed = true;
      const decl = this.routeOptions.config.auth;
      const cap =
        typeof decl === "object" && decl.authority === "tenant" ? decl.capability : undefined;
      const params = this.params as Record<string, string | undefined>;
      return db.tx(
        {
          tenantId: p.tenantId,
          requestId: this.id,
          personId: p.personId,
          actor: { kind: "person" },
        },
        async (q) => {
          const rows = await q.query<{ role: string; site_id: string | null }>(
            "SELECT role, site_id FROM app.current_grants()",
          );
          const grants: Grant[] = rows.flatMap((r) =>
            isTenantRole(r.role) ? [{ role: r.role, siteId: r.site_id }] : [],
          );
          if (cap !== undefined) {
            const siteId = cap.siteParam === undefined ? undefined : params[cap.siteParam];
            const allowed =
              cap.level === "tenant"
                ? canTenantWide(grants, cap.name)
                : siteId !== undefined && canAtSite(grants, cap.name, siteId);
            if (!allowed) throw new ProblemError("forbidden");
          }
          return fn(q, grants);
        },
        options,
      );
    });

    const refuse = (reply: FastifyReply, request: FastifyRequest, slug: ProblemSlug) =>
      sendProblem(reply, problem(slug, request.id));

    const endSession = async (reply: FastifyReply, request: FastifyRequest, idHash?: Buffer) => {
      if (idHash !== undefined) {
        await db.sessionDelete(idHash);
        request.server.live.closeSession(idHash);
      }
      reply.clearCookie(SESSION_COOKIE, sessionCookieOptions());
      return refuse(reply, request, "unauthenticated");
    };

    app.addHook("onRequest", async (request, reply) => {
      const url = request.routeOptions.url;
      if (url === undefined) return; // not found: the 404 handler answers
      const method = request.method;
      if (STATE_CHANGING.has(method) && !isCsrfExempt(method, url)) {
        const why = csrfRefusal(request.headers, publicOrigin);
        if (why !== null) {
          request.log.info(
            { event: "auth.csrf_refused", check: why },
            "cross-site request refused",
          );
          return refuse(reply, request, "cross-site");
        }
      }

      const decl = request.routeOptions.config.auth;
      if (decl === "public" || decl === undefined) return;

      const value = request.cookies[SESSION_COOKIE];
      if (value === undefined || value === "") return endSession(reply, request);
      const idHash = hashSessionId(value);
      const at = now();
      const checked = await checkSession(db, idHash, at, lifetimes);
      if (checked.kind === "ended") return endSession(reply, request, checked.deleteIdHash);
      const { row, tenantName } = checked;

      const background = request.headers[BACKGROUND_HEADER] === "1";
      if (!background && at.getTime() - row.lastActiveAt.getTime() >= TOUCH_EVERY_S * 1000) {
        await db.sessionTouch(idHash, at);
      }

      if (decl.authority !== "any" && decl.authority !== row.authority) {
        return refuse(reply, request, "wrong-authority");
      }
      const expected = row.authority === "platform" ? "platform" : `tenant:${row.tenantId ?? ""}`;
      const context = request.headers[CONTEXT_HEADER];
      if (typeof context === "string" ? context !== expected : STATE_CHANGING.has(method)) {
        return refuse(reply, request, "session-changed");
      }
      if ("mfa" in decl && decl.mfa === true && !mfaFresh(row.stepUpAt, at, lifetimes)) {
        return refuse(reply, request, "step-up-required");
      }

      request.principal = {
        personId: row.personId,
        authority: row.authority,
        tenantId: row.tenantId,
        tenantName,
        orgAlias: row.orgAlias,
        stepUpAt: row.stepUpAt,
        idHash,
      };
    });

    // A tenant route with a capability must check it through tenantTx; a
    // handler that answered without calling it is a bug, never a success.
    app.addHook("onSend", async (request, reply, payload) => {
      const decl = request.routeOptions.config.auth;
      const needsTx =
        typeof decl === "object" && decl.authority === "tenant" && decl.capability !== undefined;
      if (!needsTx || request.tenantTxUsed || reply.statusCode >= 400) return payload;
      request.log.error({ event: "auth.capability_unchecked" }, "handler did not use tenantTx");
      reply.code(500).type(PROBLEM_CONTENT_TYPE);
      return JSON.stringify(problem("internal", request.id));
    });
  },
  { name: "humanagi-authenticate", dependencies: ["humanagi-problem"] },
);
