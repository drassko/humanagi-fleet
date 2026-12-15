import { EmptyState } from "@humanagi/design-system";
import { Landmark } from "lucide-react";
import { ShellPage } from "../shell/states/states";

export function TenantsPreview() {
  return (
    <ShellPage title="Tenants">
      <EmptyState icon={Landmark} title="Tenants arrive in F-39." />
    </ShellPage>
  );
}
