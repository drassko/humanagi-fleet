// Renders every export of the package once, so the probe measures what the console will ship (F-01, file 31).
import "../src/styles/theme.css";
import { Users } from "lucide-react";
import { createRoot } from "react-dom/client";
import * as ds from "../src/index";

const noop = () => undefined;
const el = document.createElement("div");
document.body.append(el);

createRoot(el).render(
  <ds.FieldContext.Provider value={null}>
    <ds.Button>Probe</ds.Button>
    <ds.Icon icon={Users} />
    <ds.Tooltip content="Probe">
      <span>Probe</span>
    </ds.Tooltip>
    <ds.Field label="Probe">
      <ds.TextInput value="" onValueChange={noop} />
    </ds.Field>
    <ds.Select options={[]} value={null} onValueChange={noop} />
    <ds.Combobox options={[]} value={null} onValueChange={noop} />
    <ds.Checkbox checked={false} onCheckedChange={noop} aria-label="Probe" />
    <ds.DataTable
      columns={[]}
      rows={[]}
      getRowId={() => ""}
      empty={{ icon: Users, title: "Probe" }}
    />
    <ds.Tabs items={[]} value="" onValueChange={noop} />
    <ds.SideNav items={[]} currentId="" collapsed={false} onCollapsedChange={noop} />
    <ds.TopBar user={{ name: "P", email: "p" }} menuItems={[]} />
    <ds.Menu label="Probe" items={[]} />
    <ds.Dialog open={false} onOpenChange={noop} title="Probe" footer={null}>
      Probe
    </ds.Dialog>
    <ds.ConfirmDialog
      open={false}
      onOpenChange={noop}
      title="P"
      consequence="P"
      confirmLabel="P"
      onConfirm={noop}
    />
    <ds.Notice tone="info" title="Probe" />
    <ds.EmptyState icon={Users} title="Probe" />
    <ds.SecretField label="Probe" value="" />
    <ds.Tag state="active" />
    <ds.StatusChip status="idle" />
    <ds.SeverityBadge severity="ok" />
  </ds.FieldContext.Provider>,
);
console.log(ds.useFieldControl);
