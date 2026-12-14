import { EmptyState } from "@humanagi/design-system";
import { Building2, Landmark, Users } from "lucide-react";
import { ShellPage } from "../shell/states/states";

export function SitesPreview() {
  return (
    <ShellPage title="Sites">
      <EmptyState icon={Building2} title="Sites arrive in F-31." />
    </ShellPage>
  );
}

export function UsersPreview() {
  return (
    <ShellPage title="Users and roles">
      <EmptyState icon={Users} title="Users and roles arrive in F-31." />
    </ShellPage>
  );
}

export function TenantsPreview() {
  return (
    <ShellPage title="Tenants">
      <EmptyState icon={Landmark} title="Tenants arrive in F-39." />
    </ShellPage>
  );
}
