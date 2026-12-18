import {
  Button,
  ConfirmDialog,
  DataTable,
  Field,
  Menu,
  Notice,
  Select,
  type Column,
  type MenuItem,
} from "@humanagi/design-system";
import { canAtSite } from "@humanagi/shared/access";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Plus } from "lucide-react";
import { useState } from "react";
import { useWatchSites } from "../../shell/LiveProvider";
import { useMe } from "../../shell/registry";
import { ShellPage } from "../../shell/states/states";
import { ApiError, peopleApi, refreshOnForbidden } from "../people-api";
import { CertificateState } from "./CertificateState";
import { EnrollmentTokenDialog } from "./EnrollmentTokenDialog";
import { MoveRobotDialog } from "./MoveRobotDialog";
import { RegisterRobotDialog } from "./RegisterRobotDialog";
import { robotRefusalText, robotsApi, type IssuedToken, type Robot } from "./robots-api";

type Confirm = { kind: "revoke" | "retire"; robot: Robot };

/**
 * The Robots page (F-07, Technical Plan §10): one site at a time, chosen among
 * the sites where the person may manage robots. Tenant admins also issue and
 * cancel enrollment tokens. The page refetches after its own actions, and on
 * robot.certificate.changed for its site (F-10).
 */
export function RobotsPage() {
  const me = useMe();
  const grants = me.tenant?.grants ?? [];
  const queryClient = useQueryClient();
  const sitesQuery = useQuery({ queryKey: ["sites", "all"], queryFn: () => peopleApi.sites() });
  const sites = (sitesQuery.data?.items ?? []).filter((s) =>
    canAtSite(grants, "robots.manage", s.id),
  );
  const [chosen, setChosen] = useState<string | null>(null);
  const siteId = chosen ?? sites[0]?.id ?? null;
  const siteName = sites.find((s) => s.id === siteId)?.name ?? "";
  useWatchSites(siteId === null ? [] : [siteId]);
  const models = useQuery({ queryKey: ["robot-models"], queryFn: () => robotsApi.models() });
  const robots = useQuery({
    queryKey: ["robots", siteId],
    queryFn: () => robotsApi.list(siteId ?? ""),
    enabled: siteId !== null,
  });
  const [registering, setRegistering] = useState(false);
  const [moving, setMoving] = useState<Robot | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [issued, setIssued] = useState<{ robot: Robot; token: IssuedToken } | null>(null);
  const [failure, setFailure] = useState<unknown>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["robots"] });
  const onError = (err: unknown) => refreshOnForbidden(err, queryClient);
  const register = useMutation({
    mutationFn: (v: Parameters<typeof robotsApi.register>[1]) =>
      robotsApi.register(siteId ?? "", v),
    onSuccess: refresh,
    onError,
  });
  const canEnroll = siteId !== null && canAtSite(grants, "robots.enroll", siteId);

  const run = async (fn: () => Promise<unknown>) => {
    setFailure(null);
    try {
      await fn();
      await refresh();
    } catch (err) {
      onError(err);
      setFailure(err);
    }
  };

  const actions = (robot: Robot): MenuItem[] => {
    if (siteId === null) return [];
    const items: MenuItem[] = [];
    if (canEnroll) {
      items.push({
        type: "action",
        id: "token",
        label: "Issue enrollment token",
        onSelect: () =>
          void run(async () =>
            setIssued({ robot, token: await robotsApi.issueToken(siteId, robot.id) }),
          ),
      });
      if (robot.certificateState === "token_issued")
        items.push({
          type: "action",
          id: "cancel",
          label: "Cancel token",
          onSelect: () => void run(() => robotsApi.cancelToken(siteId, robot.id)),
        });
    }
    if (robot.certificateState === "valid" || robot.certificateState === "expired")
      items.push({
        type: "action",
        id: "revoke",
        label: "Revoke certificate",
        onSelect: () => setConfirm({ kind: "revoke", robot }),
      });
    if (sites.length > 1)
      items.push({
        type: "action",
        id: "move",
        label: `Move ${robot.name}`,
        onSelect: () => setMoving(robot),
      });
    items.push({
      type: "action",
      id: "retire",
      label: `Retire ${robot.name}`,
      onSelect: () => setConfirm({ kind: "retire", robot }),
    });
    return items;
  };

  const columns: Column<Robot>[] = [
    { key: "name", header: "Name", cell: (r) => r.name },
    { key: "model", header: "Model", cell: (r) => r.model.code, mono: true },
    { key: "serial", header: "Serial number", cell: (r) => r.hardwareSerial, mono: true },
    {
      key: "role",
      header: "Role",
      cell: (r) => (r.role === "guide" ? "Meet & Greet guide" : "Inspection"),
    },
    {
      key: "certificate",
      header: "Certificate",
      cell: (r) => (
        <CertificateState
          state={r.certificateState}
          notAfter={r.notAfter}
          tokenExpiresAt={r.tokenExpiresAt}
        />
      ),
    },
    {
      key: "actions",
      header: "Actions",
      align: "end",
      width: "5rem",
      cell: (r) => <Menu label={`Actions for ${r.name}`} items={actions(r)} />,
    },
  ];

  const error = robots.error ?? sitesQuery.error;
  const consequence =
    confirm?.kind === "revoke"
      ? `${confirm.robot.name} cannot connect until it enrolls again with a new token.`
      : `${confirm?.robot.name ?? "The robot"}'s certificate ends, an open token is cancelled, its serial number and name are freed, and it leaves ${siteName}. Its history is kept.`;

  return (
    <ShellPage title="Robots">
      <div className="flex flex-wrap items-end gap-4">
        <div className="min-w-64">
          <Field label="Site">
            <Select
              options={sites.map((s) => ({ value: s.id, label: s.name }))}
              value={siteId}
              onValueChange={setChosen}
              placeholder="Choose a site"
            />
          </Field>
        </div>
        {siteId === null ? null : (
          <Button variant="primary" icon={Plus} onClick={() => setRegistering(true)}>
            Register robot
          </Button>
        )}
      </div>
      {!canEnroll && siteId !== null ? (
        <p className="text-small text-hf-secondary">
          A tenant admin issues the enrollment tokens robots need.
        </p>
      ) : null}
      {failure === null ? null : (
        <Notice
          tone="error"
          title="The robot was not changed"
          {...(failure instanceof ApiError && failure.requestId !== undefined
            ? { requestId: failure.requestId }
            : {})}
        >
          {robotRefusalText(failure)}
        </Notice>
      )}
      <DataTable
        columns={columns}
        rows={robots.data?.items ?? []}
        getRowId={(r) => r.id}
        loading={sitesQuery.isPending || (siteId !== null && robots.isPending)}
        empty={{
          icon: Bot,
          title: siteId === null ? "No site to manage robots at" : "No robots at this site yet",
          description:
            siteId === null
              ? "Robots are managed per site by tenant admins and the site's managers."
              : "Register a robot, then issue its enrollment token.",
        }}
        {...(error === null
          ? {}
          : {
              error: {
                title: "Robots could not be loaded",
                detail: robotRefusalText(error),
                ...(error instanceof ApiError && error.requestId !== undefined
                  ? { requestId: error.requestId }
                  : {}),
              },
            })}
      />
      {registering ? (
        <RegisterRobotDialog
          siteName={siteName}
          models={models.data ?? []}
          open
          onOpenChange={(open) => {
            if (!open) setRegistering(false);
          }}
          onSave={async (values) => {
            await register.mutateAsync(values);
          }}
        />
      ) : null}
      {moving === null || siteId === null ? null : (
        <MoveRobotDialog
          robotName={moving.name}
          sites={sites.filter((s) => s.id !== siteId)}
          onClose={() => setMoving(null)}
          onMove={async (to) => {
            await robotsApi.move(siteId, moving.id, to);
            await refresh();
          }}
        />
      )}
      {issued === null ? null : (
        <EnrollmentTokenDialog
          robotName={issued.robot.name}
          issued={issued.token}
          onClose={() => setIssued(null)}
        />
      )}
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={
          confirm?.kind === "revoke"
            ? `Revoke ${confirm.robot.name}'s certificate?`
            : `Retire ${confirm?.robot.name ?? "the robot"}?`
        }
        consequence={consequence}
        confirmLabel={
          confirm?.kind === "revoke"
            ? `Revoke ${confirm.robot.name}'s certificate`
            : `Retire ${confirm?.robot.name ?? "robot"}`
        }
        onConfirm={async () => {
          if (confirm === null || siteId === null) return;
          try {
            if (confirm.kind === "revoke") await robotsApi.revoke(siteId, confirm.robot.id);
            else await robotsApi.retire(siteId, confirm.robot.id);
            await refresh();
          } catch (err) {
            onError(err);
            throw new Error(robotRefusalText(err), { cause: err });
          }
        }}
      />
    </ShellPage>
  );
}
