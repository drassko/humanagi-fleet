import { Button, Dialog, Field, Notice, Select, StatusChip } from "@humanagi/design-system";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useState } from "react";
import { useFleet } from "../fleet/fleet-api";
import { viewOf } from "../fleet/view";
import { ApiError } from "../people-api";
import { refusalText } from "./dispatch-text";
import { routesApi } from "./routes-api";

export interface DispatchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  siteId: string;
  routeId: string;
  /** The route version (r3). */
  number: number;
  /** The robot model the version was planned for. */
  routeModel: string;
  /** Called with the new run's ID once api has created it. */
  onDispatched: (runId: string, robotName: string) => void;
}

/** The notice every dispatch shows until A2-W aim directions are confirmed (§7). */
export const AIM_NOTICE =
  "Aim directions are not yet confirmed for A2-W robots. Check the first captures of this run, and tell your site manager if an aim is wrong.";

/**
 * The Dispatch dialog (F-18a design §7): a robot of the site with its status
 * and "Version on robot", the run's thermal range, the refusals that apply now
 * as notices, and "Dispatch to Q-07". Nothing is sent while a refusal applies.
 */
export function DispatchDialog(props: DispatchDialogProps) {
  const { open, onOpenChange, siteId, routeId, number, routeModel, onDispatched } = props;
  const fleet = useFleet(siteId);
  const [robotId, setRobotId] = useState<string | null>(null);
  const [thermal, setThermal] = useState<string | null>(null);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const groupId = useId();

  useEffect(() => {
    if (open) {
      setRobotId(null);
      setThermal(null);
      setFailure(null);
      setRequestId(crypto.randomUUID());
    }
  }, [open]);

  const robots = useMemo(() => {
    const now = Date.now();
    return (fleet.data?.robots ?? [])
      .filter((r) => r.siteId === siteId)
      .map((robot) => viewOf({ robot, offsetMs: fleet.data?.offsetMs ?? 0 }, now))
      .sort((a, b) => a.robot.name.localeCompare(b.robot.name));
  }, [fleet.data, siteId]);
  const picked = robots.find((r) => r.robot.id === robotId);
  const check = useQuery({
    queryKey: ["routes", siteId, routeId, "dispatch-check", number, robotId ?? ""],
    queryFn: () => routesApi.dispatchCheck(siteId, routeId, number, robotId ?? ""),
    enabled: open && robotId !== null,
  });
  const c = check.data;
  const name = picked?.robot.name ?? "the robot";
  const range = c?.thermalRange ?? null;
  const refusals = c?.refusals ?? [];

  const reason =
    robotId === null
      ? "Pick a robot first"
      : c === undefined
        ? "Checking the robot"
        : refusals.length > 0
          ? `${name} cannot take this route now`
          : undefined;

  const dispatch = async () => {
    if (robotId === null) return;
    setBusy(true);
    setFailure(null);
    try {
      const chosen = thermal ?? range?.default;
      const { runId } = await routesApi.dispatch(siteId, routeId, number, {
        robotId,
        requestId,
        ...(chosen === undefined ? {} : { thermalRange: chosen }),
      });
      onDispatched(runId, name);
      onOpenChange(false);
    } catch (err) {
      setFailure(err instanceof ApiError ? err : new ApiError(0, "internal", undefined, undefined));
      // The check may have changed (another run, the robot went offline): read it again.
      void check.refetch();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Dispatch r${number}`}
      description="The robot gets the mission and the map's route graph, checks the platform's signature and runs it."
      dismissible={!busy}
      footer={
        <>
          <Button
            onClick={() => onOpenChange(false)}
            {...(busy ? { disabledReason: "Dispatching" } : {})}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={() => void dispatch()}
            {...(reason === undefined ? {} : { disabledReason: reason })}
          >
            {picked === undefined ? "Dispatch" : `Dispatch to ${picked.robot.name}`}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <fieldset className="flex flex-col gap-2">
          <legend className="text-label text-hf-secondary uppercase">Robot</legend>
          {fleet.data === undefined ? (
            <p role="status" className="text-small text-hf-secondary">
              Loading the site's robots…
            </p>
          ) : robots.length === 0 ? (
            <p className="text-small text-hf-secondary">This site has no robots.</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {robots.map((r) => {
                const id = `${groupId}-${r.robot.id}`;
                return (
                  <li key={r.robot.id}>
                    <label
                      htmlFor={id}
                      className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 hover:bg-hf-raised"
                    >
                      <input
                        id={id}
                        type="radio"
                        name={groupId}
                        value={r.robot.id}
                        checked={robotId === r.robot.id}
                        onChange={() => {
                          setRobotId(r.robot.id);
                          setThermal(null);
                          setFailure(null);
                        }}
                        className="size-4"
                      />
                      <span className="text-body text-hf-primary">{r.robot.name}</span>
                      <StatusChip
                        status={r.status}
                        {...(r.lastSeen === undefined ? {} : { lastSeen: r.lastSeen })}
                      />
                      <span className="font-data text-data text-hf-secondary">
                        {r.robot.model.code}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </fieldset>
        {picked === undefined || c === undefined ? null : (
          <p className="text-small text-hf-secondary">
            Version on robot:{" "}
            <span className="font-data text-data text-hf-primary">
              {c.versionOnRobot === null ? "none yet" : `v${c.versionOnRobot}`}
            </span>
            {c.mapVersion === null ? null : (
              <>
                {" · "}sends map version{" "}
                <span className="font-data text-data text-hf-primary">v{c.mapVersion}</span>
              </>
            )}
          </p>
        )}
        {range === null ? null : (
          <div className="max-w-xs">
            <Field label="Thermal range · °C" help="Default from the thermal camera's settings">
              <Select
                options={range.values.map((v) => ({ value: v, label: v }))}
                value={thermal ?? range.default}
                onValueChange={(v) => setThermal(v)}
              />
            </Field>
          </div>
        )}
        {check.isError ? (
          <Notice tone="error" title="The check did not load">
            Try again in a moment.
          </Notice>
        ) : null}
        {refusals.length === 0 ? null : (
          <section aria-label="Why it cannot be dispatched" className="flex flex-col gap-2">
            {refusals.map((r) => (
              <Notice key={r.code} tone="error" title={`${name} cannot take r${number}`}>
                {refusalText(r, {
                  robot: name,
                  robotModel: picked?.robot.model.code ?? null,
                  routeModel,
                  routeVersion: number,
                  mapVersion: c?.mapVersion ?? null,
                })}
                {r.code === "run_active" && r.runId !== undefined ? (
                  <>
                    {" "}
                    <Link
                      className="text-hf-accent underline"
                      to={`/routes/${siteId}/runs/${r.runId}`}
                    >
                      Open that run
                    </Link>
                  </>
                ) : null}
              </Notice>
            ))}
          </section>
        )}
        {failure === null ? null : (
          <Notice
            tone="error"
            title="Not dispatched"
            {...(failure.requestId === undefined ? {} : { requestId: failure.requestId })}
          >
            {failure.detail ?? "The dispatch did not go through. Try again."}
          </Notice>
        )}
        <Notice tone="info" title="Aim directions">
          {AIM_NOTICE}
        </Notice>
      </div>
    </Dialog>
  );
}
