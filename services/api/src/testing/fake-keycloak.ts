// Synthetic test data: not real people or organizations (CLAUDE.md §5.2).
/**
 * An in-memory Keycloak Admin API for the invitee module's unit tests (F-31,
 * plan item 6): users with attributes, required actions and a password
 * credential, organizations and their members. Only the calls the invitee
 * module makes are answered; anything else fails the test. The real Admin API
 * is exercised in test/provision/broker.int.test.ts.
 */
import { randomUUID } from "node:crypto";
import { KeycloakAdmin, type Fetch } from "../keycloak/admin-client.js";

export interface FakeUser {
  id: string;
  username: string;
  email: string;
  firstName: string;
  lastName: string;
  enabled: boolean;
  createdTimestamp: number;
  requiredActions: string[];
  attributes: Record<string, string[]>;
  /** The password credential's creation time, or null without a password. */
  passwordCreatedAt: number | null;
  /** Identity-provider links (F-39: an SSO-linked account is used). */
  federatedIdentities?: { identityProvider: string }[];
}

export class FakeKeycloak {
  users = new Map<string, FakeUser>();
  /** organization ID → member user IDs */
  orgs = new Map<string, Set<string>>();
  /** organization ID → name and alias (F-39: the organization reads). */
  orgInfo = new Map<string, { name: string; alias: string }>();
  /** Every call, "METHOD path" (tests check what was not called). */
  calls: string[] = [];
  /** Advances each time a password is stored, so creation times always differ. */
  #clock = 1_000;

  admin(): KeycloakAdmin {
    return new KeycloakAdmin("https://kc.example.test", () => Promise.resolve("token"), this.fetch);
  }

  addOrg(name?: string, alias?: string): string {
    const id = randomUUID();
    this.orgs.set(id, new Set());
    this.orgInfo.set(id, {
      name: name ?? `Synthetic Org ${id.slice(0, 8)}`,
      alias: alias ?? `org-${id.slice(0, 8)}`,
    });
    return id;
  }

  /** A user as Keycloak would hold it after sign-up (used: no pending password change). */
  addUser(email: string, options: Partial<FakeUser> = {}): FakeUser {
    const user: FakeUser = {
      id: randomUUID(),
      username: email,
      email,
      firstName: "Synthetic",
      lastName: "Person",
      enabled: true,
      createdTimestamp: Date.now(),
      requiredActions: [],
      attributes: {},
      passwordCreatedAt: (this.#clock += 1),
      ...options,
    };
    this.users.set(user.id, user);
    return user;
  }

  /** The person sets their own password (what Keycloak does after UPDATE_PASSWORD). */
  personSetsPassword(id: string): void {
    const u = this.users.get(id);
    if (u === undefined) throw new Error("no such user");
    u.passwordCreatedAt = this.#clock += 1;
    u.requiredActions = u.requiredActions.filter((a) => a !== "UPDATE_PASSWORD");
  }

  orgsOf(userId: string): string[] {
    return [...this.orgs].filter(([, members]) => members.has(userId)).map(([id]) => id);
  }

  fetch: Fetch = (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace("/admin/realms/humanagi", "");
    const method = init?.method ?? "GET";
    this.calls.push(`${method} ${path}`);
    const body = init?.body === undefined ? undefined : (JSON.parse(init.body) as unknown);
    const answer = (status: number, json?: unknown, location?: string) =>
      Promise.resolve({
        status,
        text: () => Promise.resolve(json === undefined ? "" : JSON.stringify(json)),
        headers: {
          get: (h: string) => (h.toLowerCase() === "location" ? (location ?? null) : null),
        },
      });
    // Keycloak's user representation carries no credential details.
    const view = (u: FakeUser): Omit<FakeUser, "passwordCreatedAt"> => {
      const rest: Partial<FakeUser> = { ...u };
      delete rest.passwordCreatedAt;
      delete rest.federatedIdentities;
      return rest as Omit<FakeUser, "passwordCreatedAt">;
    };
    let m: RegExpMatchArray | null;

    if (method === "GET" && path === "/users") {
      const email = searchParams.get("email");
      const q = searchParams.get("q");
      const all = [...this.users.values()];
      if (email !== null) {
        return answer(
          200,
          all.filter((u) => u.email.toLowerCase() === email.toLowerCase()).map(view),
        );
      }
      if (q !== null) {
        const [key, value] = [q.slice(0, q.indexOf(":")), q.slice(q.indexOf(":") + 1)];
        const first = Number(searchParams.get("first") ?? 0);
        const hits = all.filter((u) => u.attributes[key]?.[0] === value).slice(first, first + 100);
        return answer(200, hits.map(view));
      }
    }
    if (method === "POST" && path === "/users") {
      const b = body as Partial<FakeUser>;
      if (!b.email?.includes("@")) return answer(400, { error: "invalid email" });
      const user = this.addUser(b.email, {
        firstName: b.firstName ?? "",
        lastName: b.lastName ?? "",
        attributes: b.attributes ?? {},
        passwordCreatedAt: null,
      });
      return answer(
        201,
        undefined,
        `https://kc.example.test/admin/realms/humanagi/users/${user.id}`,
      );
    }
    if ((m = path.match(/^\/users\/([^/]+)$/))) {
      const user = this.users.get(m[1] ?? "");
      if (method === "GET") return user ? answer(200, view(user)) : answer(404);
      if (method === "PUT" && user) {
        const b = body as Partial<FakeUser>;
        user.requiredActions = b.requiredActions ?? user.requiredActions;
        user.attributes = b.attributes ?? user.attributes;
        return answer(204);
      }
      if (method === "DELETE") {
        if (!user) return answer(404);
        this.users.delete(user.id);
        for (const members of this.orgs.values()) members.delete(user.id);
        return answer(204);
      }
    }
    if ((m = path.match(/^\/users\/([^/]+)\/reset-password$/)) && method === "PUT") {
      const user = this.users.get(m[1] ?? "");
      if (!user) return answer(404);
      user.passwordCreatedAt = this.#clock += 1;
      return answer(204);
    }
    if ((m = path.match(/^\/users\/([^/]+)\/federated-identity$/)) && method === "GET") {
      const user = this.users.get(m[1] ?? "");
      if (!user) return answer(404);
      return answer(200, user.federatedIdentities ?? []);
    }
    if ((m = path.match(/^\/users\/([^/]+)\/credentials$/)) && method === "GET") {
      const user = this.users.get(m[1] ?? "");
      if (!user) return answer(404);
      return answer(
        200,
        user.passwordCreatedAt === null
          ? []
          : [{ id: "cred-1", type: "password", createdDate: user.passwordCreatedAt }],
      );
    }
    const orgView = (id: string) => ({ id, ...(this.orgInfo.get(id) ?? { name: id, alias: id }) });
    if (method === "GET" && path === "/organizations") {
      const first = Number(searchParams.get("first") ?? 0);
      const max = Number(searchParams.get("max") ?? 100);
      return answer(200, [...this.orgs.keys()].slice(first, first + max).map(orgView));
    }
    if ((m = path.match(/^\/organizations\/([^/]+)$/)) && method === "GET") {
      const id = m[1] ?? "";
      return this.orgs.has(id) ? answer(200, orgView(id)) : answer(404);
    }
    if (
      (m = path.match(/^\/organizations\/members\/([^/]+)\/organizations$/)) &&
      method === "GET"
    ) {
      return answer(
        200,
        this.orgsOf(m[1] ?? "").map((id) => ({ id })),
      );
    }
    if ((m = path.match(/^\/organizations\/([^/]+)\/members$/))) {
      const members = this.orgs.get(m[1] ?? "");
      if (!members) return answer(404);
      if (method === "POST") {
        const id = body as string;
        if (members.has(id)) return answer(409);
        members.add(id);
        return answer(201);
      }
      if (method === "GET") {
        const first = Number(searchParams.get("first") ?? 0);
        return answer(
          200,
          [...members]
            .slice(first, first + 100)
            .map((id) => ({ id, email: this.users.get(id)?.email })),
        );
      }
    }
    if ((m = path.match(/^\/organizations\/([^/]+)\/members\/([^/]+)$/)) && method === "DELETE") {
      const members = this.orgs.get(m[1] ?? "");
      return answer(members?.delete(m[2] ?? "") === true ? 204 : 404);
    }
    return Promise.reject(new Error(`FakeKeycloak: unexpected ${method} ${path}`));
  };
}
