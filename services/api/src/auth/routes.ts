/**
 * The sign-in routes (F-04, Technical Plan §2 and §5): `GET /v1/auth/login`,
 * `POST /v1/auth/callback` (Keycloak's form post) and `POST /v1/auth/logout`.
 * All three are public. Refusals redirect to `/no-access?reason=<code>`, create
 * no session and leave any current session untouched.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { SignInRefusal } from "@humanagi/shared/access";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Type } from "typebox";
import type { AuthConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { CONSOLE_CLIENT } from "../keycloak/realm/spec.js";
import { problem, RETRY_AFTER_S, sendProblem } from "../plugins/problem.js";
import { sessionCookieOptions } from "./authenticate.js";
import { authLog } from "./log.js";
import {
  LOGIN_COOKIE,
  LOGIN_COOKIE_PATH,
  LOGIN_TTL_S,
  openLogin,
  sealLogin,
  type Intent,
  type LoginState,
} from "./login-cookie.js";
import { IdpUnavailable, randomToken, scopeFor, type Oidc } from "./oidc.js";
import { safeReturnTo, withSignedIn } from "./return-to.js";
import {
  hashSessionId,
  logHash,
  SESSION_COOKIE,
  sessionFromTokens,
  type SessionDb,
} from "./session.js";

export interface AuthRoutesOptions {
  db: SessionDb & Pick<Db, "sessionDelete">;
  oidc: Oidc;
  config: Pick<
    AuthConfig,
    "publicOrigin" | "cookieKey" | "rateLimitPerMin" | "sessionIdleS" | "sessionMaxS" | "mfaMaxAgeS"
  >;
  now: () => Date;
}

/** The callback's form body is small; anything larger is not Keycloak's. */
export const CALLBACK_BODY_LIMIT = 16 * 1024;

const ALIAS = "^[a-z0-9][a-z0-9-]{0,62}$";

const LoginQuery = Type.Object({
  intent: Type.Optional(
    Type.Union([Type.Literal("auto"), Type.Literal("tenant"), Type.Literal("platform")]),
  ),
  org: Type.Optional(Type.String({ pattern: ALIAS })),
  return_to: Type.Optional(Type.String({ maxLength: 2048 })),
  login_hint: Type.Optional(Type.String({ maxLength: 254 })),
  step_up: Type.Optional(Type.Literal("1")),
});

const CallbackBody = Type.Object(
  {
    state: Type.Optional(Type.String({ maxLength: 1024 })),
    code: Type.Optional(Type.String({ maxLength: 4096 })),
    error: Type.Optional(Type.String({ maxLength: 256 })),
  },
  { additionalProperties: true },
);

const LogoutResponse = Type.Object({ logoutUrl: Type.String() }, { additionalProperties: false });

function loginCookieOptions() {
  return {
    path: LOGIN_COOKIE_PATH,
    httpOnly: true,
    secure: true,
    sameSite: "lax" as const,
    maxAge: LOGIN_TTL_S,
  };
}

export function authRoutes({ db, oidc, config, now }: AuthRoutesOptions) {
  const rateLimit = { max: config.rateLimitPerMin, timeWindow: 60_000 };
  const lifetimes = {
    sessionIdleS: config.sessionIdleS,
    sessionMaxS: config.sessionMaxS,
    mfaMaxAgeS: config.mfaMaxAgeS,
  };

  async function redirectToKeycloak(
    reply: FastifyReply,
    login: LoginState,
    leg: { promptLogin: boolean; loginHint?: string },
  ) {
    reply.setCookie(
      LOGIN_COOKIE,
      await sealLogin(login, config.cookieKey, now()),
      loginCookieOptions(),
    );
    const url = oidc.authorizationUrl({
      scope: login.scope,
      state: login.state,
      nonce: login.nonce,
      verifier: login.verifier,
      promptLogin: leg.promptLogin,
      mfa: login.mfaRequested,
      ...(leg.loginHint === undefined ? {} : { loginHint: leg.loginHint }),
    });
    return reply.redirect(url, 303);
  }

  return async (app: FastifyInstance) => {
    const typed = app.withTypeProvider<TypeBoxTypeProvider>();

    typed.get(
      "/v1/auth/login",
      {
        config: { auth: "public", audit: "none", rateLimit },
        schema: {
          summary: "Start a sign-in: redirects to Keycloak",
          querystring: LoginQuery,
          response: {
            303: { description: "To Keycloak's sign-in page", type: "null" },
          },
        },
      },
      async (request, reply) => {
        const q = request.query;
        const intent: Intent = q.intent ?? "auto";
        if (intent === "tenant" && q.org === undefined) {
          return sendProblem(
            reply,
            problem("validation", request.id, {
              errors: [{ path: "querystring/org", message: "is required with intent=tenant" }],
            }),
          );
        }
        try {
          await oidc.ready();
        } catch (err) {
          request.log.warn({ err }, "sign-in start: Keycloak unreachable");
          reply.header("Retry-After", String(RETRY_AFTER_S));
          return sendProblem(
            reply,
            problem("service-unavailable", request.id, { detail: "Sign-in is unavailable." }),
          );
        }
        const org = intent === "tenant" ? (q.org ?? null) : null;
        const login: LoginState = {
          state: randomToken(),
          nonce: randomToken(),
          verifier: randomToken(),
          intent,
          org,
          returnTo: safeReturnTo(q.return_to, config.publicOrigin),
          scope: scopeFor(intent, org),
          startedAt: Math.floor(now().getTime() / 1000),
          mfaRequested: intent === "platform" || q.step_up === "1",
          stepUpOf: null,
        };
        authLog(request.log).info(
          { event: "auth.login_started", intent, mfa: login.mfaRequested },
          "sign-in started",
        );
        return redirectToKeycloak(
          reply,
          login,
          q.login_hint === undefined
            ? { promptLogin: true }
            : { promptLogin: true, loginHint: q.login_hint },
        );
      },
    );

    // The callback has its own scope: the only route that parses a form body.
    await app.register((scope, _opts, done) => {
      scope.addContentTypeParser(
        "application/x-www-form-urlencoded",
        { parseAs: "string", bodyLimit: CALLBACK_BODY_LIMIT },
        (_request, body, done) => {
          done(null, Object.fromEntries(new URLSearchParams(body as string)));
        },
      );
      scope.withTypeProvider<TypeBoxTypeProvider>().post(
        "/v1/auth/callback",
        {
          bodyLimit: CALLBACK_BODY_LIMIT,
          // A malformed post is not Keycloak's: it ends as an expired sign-in, not a JSON 400.
          attachValidation: true,
          config: { auth: "public", audit: "none", rateLimit },
          schema: {
            summary: "Keycloak's form post at the end of a sign-in",
            consumes: ["application/x-www-form-urlencoded"],
            body: CallbackBody,
            response: {
              303: {
                description:
                  "To the console (return_to with signed_in=1), to Keycloak for the second factor, or to /no-access?reason=<code>",
                type: "null",
              },
            },
          },
        },
        (request, reply) =>
          callback(
            request,
            reply,
            request.validationError === undefined ? (request.body ?? {}) : {},
          ),
      );
      done();
    });

    async function callback(
      request: FastifyRequest,
      reply: FastifyReply,
      body: { state?: string; code?: string; error?: string },
    ) {
      const log = authLog(request.log);
      const login = await openLogin(request.cookies[LOGIN_COOKIE], config.cookieKey, now());
      reply.clearCookie(LOGIN_COOKIE, {
        path: LOGIN_COOKIE_PATH,
        secure: true,
        httpOnly: true,
        sameSite: "lax",
      });
      const refuse = (reason: SignInRefusal) => {
        log.info({ event: "auth.callback", outcome: reason }, "sign-in refused");
        return reply.redirect(`/no-access?reason=${reason}`, 303);
      };
      if (login === null || body.state === undefined || body.state !== login.state) {
        return refuse("login_expired");
      }
      if (body.error !== undefined || body.code === undefined) return refuse("login_error");

      let tokens: { idToken: string };
      try {
        tokens = await oidc.exchange(body.code, login.verifier);
      } catch (err) {
        if (!(err instanceof IdpUnavailable)) throw err;
        log.warn({ err: { message: err.message } }, "code exchange failed");
        return refuse("idp_unavailable");
      }

      const result = await sessionFromTokens(
        {
          db,
          oidc,
          now,
          lifetimes,
          requestId: request.id,
          warn: (obj, msg) => log.warn(obj, msg),
        },
        tokens,
        {
          clientId: CONSOLE_CLIENT,
          nonce: login.nonce,
          startedAt: login.startedAt,
          mfaRequested: login.mfaRequested,
          intent: login.intent,
          org: login.org,
          stepUpOf: login.stepUpOf,
        },
      );

      if (result.kind === "refused") return refuse(result.reason);
      if (result.kind === "step-up") {
        log.info({ event: "auth.step_up", intent: login.intent }, "second factor requested");
        const next: LoginState = {
          ...login,
          state: randomToken(),
          nonce: randomToken(),
          verifier: randomToken(),
          mfaRequested: true,
          stepUpOf: { personId: result.person, orgAlias: result.org },
        };
        return redirectToKeycloak(
          reply,
          next,
          result.loginHint === null
            ? { promptLogin: false }
            : { promptLogin: false, loginHint: result.loginHint },
        );
      }

      // A sign-in that creates a session replaces the current one (§2).
      const previous = request.cookies[SESSION_COOKIE];
      if (previous !== undefined && previous !== "") {
        const previousHash = hashSessionId(previous);
        await db.sessionDelete(previousHash);
        // Its live sockets close; the console then asks /v1/me and reloads (F-09).
        request.server.live.closeSession(previousHash);
      }
      reply.setCookie(SESSION_COOKIE, result.cookie, sessionCookieOptions());
      log.info(
        {
          event: "auth.callback",
          outcome: "session",
          authority: result.session.authority,
          tenant_id: result.session.tenantId,
          session_hash: logHash(result.idHash),
          kc_sid_hash: logHash(result.session.kcSid),
          step_up: result.session.stepUpAt !== null,
        },
        "session created",
      );
      return reply.redirect(withSignedIn(login.returnTo), 303);
    }

    typed.post(
      "/v1/auth/logout",
      {
        config: { auth: "public", audit: "none" },
        schema: {
          summary: "End the session; answers Keycloak's logout URL",
          response: { 200: LogoutResponse },
        },
      },
      async (request, reply) => {
        const value = request.cookies[SESSION_COOKIE];
        let sessionHash: string | null = null;
        if (value !== undefined && value !== "") {
          const idHash = hashSessionId(value);
          sessionHash = logHash(idHash);
          await db.sessionDelete(idHash);
          request.server.live.closeSession(idHash);
        }
        reply.clearCookie(SESSION_COOKIE, sessionCookieOptions());
        authLog(request.log).info(
          { event: "auth.logout", session_hash: sessionHash },
          "signed out",
        );
        return { logoutUrl: oidc.logoutUrl() };
      },
    );
  };
}
