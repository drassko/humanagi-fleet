/**
 * The F-31 routes as the console calls them (design "Route contracts"): every
 * call goes through `apiFetch`; a refusal becomes an `ApiError` carrying the
 * problem's type and request ID, and `forbidden` refreshes `/v1/me` (§10).
 */
import type { TenantRole } from "@humanagi/shared/access";
import { apiFetch } from "../shell/api";

export interface Site {
  id: string;
  name: string;
  timezone: string;
  address: string | null;
  updatedAt: string;
}

export interface PersonGrant {
  grantId: string;
  role: TenantRole;
  siteId: string | null;
  readOnly: boolean;
}

export interface Person {
  membershipId: string;
  personId: string;
  name: string;
  email: string | null;
  status: "active" | "invited" | "suspended";
  invitedUntil: string | null;
  invitedBy: { personId: string; name: string | null } | null;
  joinedWithCode: boolean;
  grants: PersonGrant[];
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface Invitation {
  membershipId: string;
  invitedUntil: string;
  link: string;
  code?: string;
  codeWithheld?: "used";
}

/** A refused or failed API call. `type` is the problem's slug (the URN's last part). */
export class ApiError extends Error {
  override name = "ApiError";
  constructor(
    readonly status: number,
    readonly type: string,
    readonly requestId: string | undefined,
    readonly detail: string | undefined,
  ) {
    super(`${status} ${type}`);
  }
}

/**
 * After `forbidden`, the person's grants may have shrunk (§10): refetch
 * `/v1/me`, so the navigation and the page show what they may still do.
 */
export function refreshOnForbidden(
  err: unknown,
  queryClient: { invalidateQueries(filter: { queryKey: string[] }): Promise<void> },
): void {
  if (err instanceof ApiError && err.type === "forbidden") {
    void queryClient.invalidateQueries({ queryKey: ["me"] });
  }
}

/** One API call through `apiFetch`; a non-2xx answer throws an `ApiError`. F-39's tenant calls use it too. */
export async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined) headers.set("content-type", "application/json");
  const response = await apiFetch(path, { ...init, headers });
  if (response.ok) {
    return (response.status === 204 ? undefined : await response.json()) as T;
  }
  let type = "internal";
  let requestId: string | undefined;
  let detail: string | undefined;
  try {
    const body = (await response.json()) as { type?: string; request_id?: string; detail?: string };
    type = body.type?.split(":").pop() ?? type;
    requestId = body.request_id;
    detail = body.detail;
  } catch {
    // A body that is not a problem: keep the defaults.
  }
  throw new ApiError(response.status, type, requestId, detail);
}

const json = (body: unknown) => JSON.stringify(body);
const page = (cursor?: string) =>
  cursor === undefined ? "?limit=100" : `?limit=100&cursor=${encodeURIComponent(cursor)}`;

export const peopleApi = {
  sites: (cursor?: string) => call<Page<Site>>(`/v1/sites${page(cursor)}`),
  createSite: (site: { name: string; timezone: string; address?: string }) =>
    call<Site>("/v1/sites", { method: "POST", body: json(site) }),
  updateSite: (id: string, patch: { name?: string; timezone?: string; address?: string | null }) =>
    call<Site>(`/v1/sites/${id}`, { method: "PATCH", body: json(patch) }),
  deleteSite: (id: string) => call<undefined>(`/v1/sites/${id}`, { method: "DELETE" }),

  people: (cursor?: string) => call<Page<Person>>(`/v1/people${page(cursor)}`),
  sitePeople: (siteId: string, cursor?: string) =>
    call<Page<Person>>(`/v1/sites/${siteId}/people${page(cursor)}`),

  invite: (body: {
    invitationId: string;
    email: string;
    firstName: string;
    lastName: string;
    grants: { role: TenantRole; siteId: string | null }[];
  }) => call<Invitation>("/v1/invitations", { method: "POST", body: json(body) }),
  inviteAtSite: (
    siteId: string,
    body: {
      invitationId: string;
      email: string;
      firstName: string;
      lastName: string;
      roles: TenantRole[];
    },
  ) =>
    call<Invitation | { personId: string; grants: PersonGrant[] }>(
      `/v1/sites/${siteId}/invitations`,
      {
        method: "POST",
        body: json(body),
      },
    ),
  reissue: (membershipId: string, siteId: string | null) =>
    call<Invitation>(
      siteId === null
        ? `/v1/invitations/${membershipId}/reissue`
        : `/v1/sites/${siteId}/invitations/${membershipId}/reissue`,
      { method: "POST", body: json({ invitationId: crypto.randomUUID() }) },
    ),

  grant: (personId: string, role: TenantRole, siteId: string | null, atSite: boolean) =>
    atSite && siteId !== null
      ? call<PersonGrant>(`/v1/sites/${siteId}/people/${personId}/grants`, {
          method: "POST",
          body: json({ role }),
        })
      : call<PersonGrant>(`/v1/people/${personId}/grants`, {
          method: "POST",
          body: json({ role, siteId }),
        }),
  revoke: (grant: PersonGrant, atSite: string | null) =>
    call<undefined>(
      atSite === null
        ? `/v1/grants/${grant.grantId}`
        : `/v1/sites/${atSite}/grants/${grant.grantId}`,
      { method: "DELETE" },
    ),
  suspend: (personId: string) => call<Person>(`/v1/people/${personId}/suspend`, { method: "POST" }),
  reactivate: (personId: string) =>
    call<Person>(`/v1/people/${personId}/reactivate`, { method: "POST" }),
  remove: (personId: string) => call<undefined>(`/v1/people/${personId}`, { method: "DELETE" }),
};

/** One sentence per refusal the pages show (§10). */
export function refusalText(err: unknown): string {
  const type = err instanceof ApiError ? err.type : "internal";
  switch (type) {
    case "email-domain-not-allowed":
      return "New accounts can only use this tenant's email domains. Ask the platform operator to add the domain.";
    case "pending-elsewhere":
      return "This person has a pending invitation from another organization.";
    case "invite-needs-admin":
      return "This email already has an account. Ask a tenant admin to invite it.";
    case "already-member":
      return "This person is already a member. Change their roles instead.";
    case "member-suspended":
      return "This person is suspended. Reactivate them instead.";
    case "invitation-in-progress":
      return "Another change for this email is in progress. Try again in a moment.";
    case "invitation-limit":
      return "This tenant has too many pending invitations. Cancel some first.";
    case "rate-limited":
      return "You have sent many invitations in the last hour. Try again later.";
    case "last-admin":
      return "The tenant needs at least one active tenant admin.";
    case "not-on-self":
      return "You cannot do this to yourself.";
    case "site-in-use":
      return "People still have roles on this site. Revoke them before deleting it.";
    case "name-taken":
      return "Another site already has this name.";
    case "service-unavailable":
      return "The sign-in service could not be reached. Try again.";
    case "forbidden":
      return "You are no longer allowed to do this.";
    default:
      return "Something went wrong. Try again; if it keeps failing, send the request ID to support.";
  }
}
