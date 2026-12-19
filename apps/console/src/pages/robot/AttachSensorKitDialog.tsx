/**
 * Choosing a kit from the tenant's pool to attach to a robot (F-11, Technical
 * Plan §7). Kits whose sensor platform type does not fit the robot's model are
 * listed with the models they fit and cannot be chosen (CLAUDE.md §20.6).
 */
import { Button, Dialog, Notice } from "@humanagi/design-system";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "../people-api";
import { sensorApi, sensorKitKey, sensorPoolKey, useSensorPool } from "./sensor-api";

/** What went wrong, object first (CLAUDE.md §20.8). */
const ATTACH_FAILURES: Record<string, string> = {
  "assignment-not-current": "Sensor kit withdrawn: it is no longer assigned to this tenant.",
  "already-attached": "Sensor kit attached to another robot.",
  "robot-has-kit": "Robot already has a sensor kit. Detach it first.",
  "kit-model-mismatch": "Sensor kit does not fit this robot model.",
  "not-found": "Robot not found at this site.",
};

export function AttachSensorKitDialog({
  open,
  onOpenChange,
  siteId,
  robotId,
  robotName,
  robotModel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  siteId: string;
  robotId: string;
  robotName: string;
  /** The robot model's code, for example A2-W. */
  robotModel: string;
}) {
  const queryClient = useQueryClient();
  const pool = useSensorPool(siteId, open);
  const attach = useMutation({
    mutationFn: (assignmentId: string) => sensorApi.attach(siteId, robotId, assignmentId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: sensorKitKey(robotId) });
      await queryClient.invalidateQueries({ queryKey: sensorPoolKey(siteId) });
      onOpenChange(false);
    },
  });
  const failure =
    attach.error instanceof ApiError
      ? (ATTACH_FAILURES[attach.error.type] ?? "Sensor kit not attached.")
      : attach.error === null
        ? null
        : "Sensor kit not attached.";
  const items = pool.data?.items ?? [];
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) attach.reset();
        onOpenChange(next);
      }}
      title={`Attach a sensor kit to ${robotName}`}
      description="Kits in this tenant's pool. A kit can be on one robot at a time."
      footer={
        <Button variant="secondary" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
      }
    >
      <div className="flex flex-col gap-3">
        {failure !== null ? (
          <Notice
            tone="error"
            title={failure}
            {...(attach.error instanceof ApiError && attach.error.requestId !== undefined
              ? { requestId: attach.error.requestId }
              : {})}
          />
        ) : null}
        {pool.isPending ? <p className="text-body text-hf-secondary">Loading the pool…</p> : null}
        {pool.isError ? (
          <Notice
            tone="error"
            title="Sensor kit pool not loaded. Close this dialog and try again."
            {...(pool.error instanceof ApiError && pool.error.requestId !== undefined
              ? { requestId: pool.error.requestId }
              : {})}
          />
        ) : null}
        {pool.isSuccess && items.length === 0 ? (
          <p className="text-body text-hf-secondary">
            Sensor kits: none in the pool. Your platform administrator assigns kits to this tenant.
          </p>
        ) : null}
        <ul className="flex flex-col gap-2" aria-label="Sensor kits in the pool">
          {items.map((item) => {
            const fits = item.robotModels.includes(robotModel);
            return (
              <li
                key={item.assignmentId}
                className="flex items-center justify-between gap-3 rounded-md border border-hf-subtle bg-hf-raised p-3"
              >
                <span className="flex flex-col">
                  <span className="text-body-strong">{item.label}</span>
                  <span className="text-small text-hf-muted">
                    {item.platformType.model ?? item.platformType.id}
                  </span>
                </span>
                {fits ? (
                  <Button
                    size="sm"
                    variant="primary"
                    loading={attach.isPending && attach.variables === item.assignmentId}
                    onClick={() => attach.mutate(item.assignmentId)}
                  >
                    Attach {item.label}
                  </Button>
                ) : (
                  <span className="text-small text-hf-secondary">
                    Fits {item.robotModels.join(", ")} only
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </Dialog>
  );
}
