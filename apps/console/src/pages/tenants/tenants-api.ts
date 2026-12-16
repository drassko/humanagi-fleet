/**
 * The super admin's tenant routes as the console calls them (F-39 design
 * "Route contracts", plan item 35), through `people-api.ts`'s `call()`. No
 * `refreshOnForbidden`: the platform routes never answer `forbidden` for a
 * session change.
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ApiError, call } from "../people-api";

export interface TenantSummary {
  tenantId: string;
  name: string;
  /** Null when the tenant's sign-in organization could not be read. */
  alias: string | null;
  status: "provisioning" | "active" | "suspended";
  emailDomains: string[];
  createdAt: string;
  awaitingFirstAdmin: boolean;
}

export interface AdminInput {
  email: string;
  firstName: string;
  lastName: string;
}

export interface CreateTenantInput {
  name: string;
  alias: string;
  emailDomains: string[];
  admin: AdminInput;
}

/** The link and, when one was set, the shown-once code. */
export interface Issued {
  link: string;
  code?: string;
  invitedUntil: string;
}

export const TENANTS_KEY = ["platform", "tenants"];

const json = (body: unknown) => JSON.stringify(body);

export const tenantsApi = {
  list: () => call<{ items: TenantSummary[] }>("/v1/platform/tenants"),
  create: (body: CreateTenantInput) =>
    call<Issued & { tenantId: string }>("/v1/platform/tenants", {
      method: "POST",
      body: json(body),
    }),
  inviteAdmin: (tenantId: string, body: { admin: AdminInput; reason: string | null }) =>
    call<Issued & { membershipId: string }>(`/v1/platform/tenants/${tenantId}/admins`, {
      method: "POST",
      body: json(body),
    }),
};

/**
 * Whether the list may have changed though the call failed: another request
 * is running (409), or `api` stopped waiting while the broker went on (504).
 */
export function listMayHaveChanged(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    (err.status === 504 ||
      err.type === "provisioning-in-progress" ||
      err.type === "invitation-in-progress")
  );
}

function refreshList(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: TENANTS_KEY });
}

export function useTenants() {
  return useQuery({
    queryKey: TENANTS_KEY,
    queryFn: async () => (await tenantsApi.list()).items,
  });
}

export function useCreateTenant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: tenantsApi.create,
    onSuccess: () => refreshList(queryClient),
    onError: (err) => {
      if (listMayHaveChanged(err)) refreshList(queryClient);
    },
  });
}

export function useInviteTenantAdmin(tenantId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { admin: AdminInput; reason: string | null }) =>
      tenantsApi.inviteAdmin(tenantId, body),
    onSuccess: () => refreshList(queryClient),
    onError: (err) => {
      if (listMayHaveChanged(err)) refreshList(queryClient);
    },
  });
}
